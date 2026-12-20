import test from "node:test";
import assert from "node:assert/strict";
import { doubtfulLines, layerTextOf, parseNumberedLines, placeWords } from "../lib/pageText.js";

// The model's words back onto the print (PRD PIPE-14).

const box = (x, w, y = 100, h = 26) => ({ x, y, w, h });
const lineOf = (...words) => {
  const x = Math.min(...words.map((w) => w.x));
  return { ...box(x, Math.max(...words.map((w) => w.x + w.w)) - x), words };
};

test("the PDF's old text is put on the line it stands on, right to left", () => {
  const lines = [lineOf(box(500, 300)), { ...lineOf(box(500, 300)), y: 160 }];
  const item = (text, x, y, h = 30) => ({ text, x, y, w: 100, h });
  assert.deepEqual(layerTextOf(lines, [
    item("שני", 520, 124), item("ראשון", 680, 124), item("למטה", 600, 184),
    item("רחוק", 100, 124), // beside the lines, on none
    item("זעיר", 600, 124, 8), // a vowel point's size
  ]), ["ראשון שני", "למטה"]);
  assert.deepEqual(layerTextOf(lines, [item("* • ־ : T", 520, 124)]), ["", ""], "signs are not a hint");
});

test("the answer is read by its numbers, without vowel points", () => {
  assert.deepEqual(
    parseNumberedLines("1|בְּרֵאשִׁית  בָּרָא\nהקדמה של המודל\n3| אלהים \n4|\n9|אין שורה כזו\n1|שוב", 4),
    ["בראשית ברא", null, "אלהים", null]
  );
});

const HINTS = ["וראה בעינץד כי לא תעבר", "הידדן הזה וצו את יהושע", "וחזקהו ואמצהו כי הוא", "יעבר לפני העם הזה"];
const READ = ["וראה בעיניך כי לא תעבר", "הירדן הזה וצו את יהושע", "וחזקהו ואמצהו כי הוא", "יעבר לפני העם הזה"];

// The model recited the opening of the parasha whose name headed the page.
test("a verse from somewhere else is doubtful; a right one over a broken layer is not", () => {
  assert.deepEqual(doubtfulLines(READ, HINTS), []);
  assert.deepEqual(doubtfulLines(["אדני יהוה אתה החלות להראות", ...READ.slice(1)], HINTS), [0]);
  assert.deepEqual(doubtfulLines([null, "גמל", "קק", "טט"], ["וראה בעיניך", "", "קצר", "גם"]), [], "nothing to judge by");
});

test("a layer most of the page disagrees with is the one that is wrong", () => {
  assert.deepEqual(doubtfulLines(READ, [...HINTS.slice(1), "דברים אחרים לגמרי מכאן"]), []);
});

test("as many words as blots: each word over its own", () => {
  const line = lineOf(box(700, 60), box(600, 80), box(500, 40));
  assert.deepEqual(placeWords("אמר רבי לו", line).map(({ text, x, w }) => [text, x, w]),
    [["אמר", 700, 60], ["רבי", 600, 80], ["לו", 500, 40]]);
});

test("a word whose letters were spaced out covers all its pieces", () => {
  // "לשבטא" in five pieces, then "דא" whole.
  const pieces = [0, 1, 2, 3, 4].map((i) => box(880 - i * 40, 20));
  const placed = placeWords("לשבטא דא", lineOf(...pieces, box(600, 40)));
  assert.deepEqual(placed.map(({ x, w }) => [x, w]), [[720, 180], [600, 40]]);
});

test("words printed as one blot share it, in order, without overlapping", () => {
  const [first, second, third] = placeWords("על פי הדין", lineOf(box(700, 100), box(500, 80)));
  assert.ok(first.x > second.x && first.x >= second.x + second.w, "apart");
  assert.ok(second.x >= 700 && first.x + first.w === 800, "inside the blot");
  assert.deepEqual([third.x, third.w], [500, 80]);
});

test("words that cannot be fitted to the ink are spread along the line, and none is lost", () => {
  const placed = placeWords("א ב ג ד ה ו ז ח ט י", lineOf(box(100, 400)));
  assert.equal(placed.length, 10);
  assert.ok(placed.every((w, i) => i === 0 || w.x < placed[i - 1].x));
  assert.ok(placed.at(-1).x >= 99);
  assert.deepEqual(placeWords("  ", lineOf(box(100, 400))), []);
});
