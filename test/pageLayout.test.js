import test from "node:test";
import assert from "node:assert/strict";
import { findBlots, findLines } from "../lib/pageLayout.js";

// Where a printed page's lines and words are, from its ink (PRD PIPE-14). The
// pages here are drawn as boxes: a letter is 20 × 26, a word space 18.

const LETTER = 20;
const HEIGHT = 26;
const SPACE = 18;

// Letters of one line, right to left from `right`: a list of word lengths.
const line = (right, y, words, { h = HEIGHT, w = LETTER, space = SPACE } = {}) => {
  const out = [];
  let x = right;
  for (const length of words) {
    for (let i = 0; i < length; i++) {
      x -= w;
      out.push({ x, y, w: w - 3, h });
    }
    x -= space;
  }
  return out;
};
const widths = (l) => l.words.length;

test("blots are the connected pieces of ink, and a faint grey is paper", () => {
  const picture = [
    "##....#",
    ".#....#",
    ".##..##",
    "....g..",
    "#......",
  ];
  const rgba = new Uint8ClampedArray(picture.join("").split("").flatMap((c) => {
    const v = { "#": 0, g: 200, ".": 255 }[c];
    return [v, v, v, 255];
  }));
  assert.deepEqual(findBlots(rgba, 7, 5), [
    { x: 0, y: 0, w: 3, h: 3 }, { x: 5, y: 0, w: 2, h: 3 }, { x: 0, y: 4, w: 1, h: 1 },
  ]);
});

test("two arms that meet lower down are one blot", () => {
  const picture = ["#.#", "#.#", "###"];
  const rgba = new Uint8ClampedArray(picture.join("").split("").flatMap((c) => Array(3).fill(c === "#" ? 0 : 255).concat(255)));
  assert.deepEqual(findBlots(rgba, 3, 3), [{ x: 0, y: 0, w: 3, h: 3 }]);
});

test("lines go down the page, and words right to left", () => {
  const lines = findLines([...line(900, 160, [2, 5]), ...line(900, 100, [3, 4, 2])]);
  assert.deepEqual(lines.map(widths), [3, 2]);
  const [first] = lines;
  assert.ok(first.y < lines[1].y);
  assert.ok(first.words[0].x > first.words[1].x && first.words[1].x > first.words[2].x);
  assert.equal(first.words[0].x, 840);
});

test("vowel points under large letters are not a line of their own", () => {
  const verse = [100, 190].flatMap((y) => line(900, y, [4, 4, 4], { h: 50, w: 40 }));
  const points = [100, 190].flatMap((y) => line(890, y + 56, [4, 4, 4], { h: 9, w: 40 }));
  assert.equal(findLines([...verse, ...points]).length, 2);
});

test("a blank page, or a picture with a few specks, has no lines", () => {
  assert.deepEqual(findLines([]), []);
  assert.deepEqual(findLines([{ x: 5, y: 5, w: 900, h: 900 }, { x: 1, y: 1, w: 2, h: 2 }]), []);
});

test("dirt beside a line does not stretch it across the page", () => {
  const lines = findLines([...line(900, 100, [3, 4]), ...line(900, 160, [3, 4]), { x: 100, y: 100, w: 5, h: 26 }]);
  assert.equal(lines[0].words.length, 2);
  assert.ok(lines[0].x > 600);
});

// ── Columns ─────────────────────────────────────────────────────────────────

const rows = (count, from = 100) => Array.from({ length: count }, (_, i) => from + i * 60);
// Nine letters and two spaces: 216 wide. Right column 700–916, left one 400–616.
const column = (right, count, from) => rows(count, from).map((y) => line(right, y, [3, 3, 3]));

test("two columns are read one whole and then the other, the right one first", () => {
  const lines = findLines([...column(916, 6), ...column(616, 6)].flat());
  assert.equal(lines.length, 12);
  assert.ok(lines.slice(0, 6).every((l) => l.x >= 700 && l.columns), "the right column");
  assert.ok(lines.slice(6).every((l) => l.x < 620 && l.columns), "then the left");
});

test("a full line above the columns and one below stay whole, in their places", () => {
  const full = (y) => line(916, y, [3, 3, 3, 4, 4, 3, 3]);
  const lines = findLines([full(40), ...column(916, 6), ...column(616, 6), full(460)].flat());
  assert.equal(lines.length, 14);
  assert.equal(widths(lines[0]), 7);
  assert.equal(widths(lines[13]), 7);
});

test("the wide spaces of justified lines do not make columns", () => {
  // Six lines whose words happen to leave the same place empty, at ragged edges.
  const ragged = rows(6).flatMap((y, i) => [...line(916, y, [4, i % 2 ? 5 : 4, 1 + (i % 3)]), ...line(640 - (i % 3) * 14, y, [4, 4])]);
  assert.equal(findLines(ragged).length, 6);
});

test("a list's bullets belong to its lines", () => {
  const list = rows(6).flatMap((y) => [{ x: 900, y: y + 2, w: 18, h: 20 }, ...line(820, y, [4, 4, 4])]);
  assert.equal(findLines(list).length, 6);
});
