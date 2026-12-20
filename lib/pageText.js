// @ts-check
// Putting the words a model read back onto the lines and words of the page
// (lib/pageLayout.js), so that selecting the print selects the right text.
//
// The model is sent the picture and the page's lines, numbered, each with what
// the PDF's own broken text layer says there; it answers `number|text`. What it
// cannot be trusted with is position — and, now and then, a verse it knows by
// heart and did not read.
//
// Pure functions, no I/O.

/** @typedef {import("./pageLayout.js").Box} Box */
/** @typedef {import("./pageLayout.js").Line} Line */
/** @typedef {import("./pdfPages.js").LayerItem} LayerItem */
/** @typedef {{ text: string, x: number, w: number }} PlacedWord */

const NIKUD = /[\u0591-\u05BD\u05BF-\u05C7]/g;
const letters = (/** @type {string} */ text) => text.replace(/[^\u05D0-\u05EAa-zA-Z0-9]/g, "");

/**
 * What the PDF's text layer has on each line, right to left. Its items are
 * put on a line by their middle; one far from every line, or much smaller than
 * the line it would join, is left out, and so is a line of mere signs.
 *
 * @param {Line[]} lines
 * @param {LayerItem[]} layer
 * @returns {string[]}
 */
export const layerTextOf = (lines, layer) => {
  /** @type {LayerItem[][]} */
  const on = lines.map(() => []);
  for (const item of layer) {
    const x = item.x + item.w / 2;
    const y = item.y - 0.35 * item.h;
    let best = -1;
    let least = Infinity;
    lines.forEach((l, i) => {
      if (x < l.x - 10 || x > l.x + l.w + 10) return;
      const away = Math.abs(y - (l.y + l.h / 2));
      if (away < least) [best, least] = [i, away];
    });
    if (best >= 0 && least < 0.8 * lines[best].h && item.h > 0.5 * lines[best].h) on[best].push(item);
  }
  return on.map((items) => {
    const text = items.sort((a, b) => b.x - a.x).map((i) => i.text).join(" ");
    // Dashes and stars where a line of verse stands: shown it, the model copies it.
    return letters(text).length >= 0.5 * text.replace(/\s/g, "").length ? text : "";
  });
};

/**
 * The model's answer as one text per line, null for a line it left out. The
 * number is taken at its word: it is printed beside the line on the picture.
 * Points and cantillation marks go: the archive is searched and quoted without
 * them.
 * @param {string} answer
 * @param {number} count  how many lines there are
 * @returns {(string | null)[]}
 */
export const parseNumberedLines = (answer, count) => {
  /** @type {(string | null)[]} */
  const texts = Array.from({ length: count }, () => null);
  for (const row of answer.split("\n")) {
    const match = row.match(/^\s*(\d+)\s*\|(.*)$/);
    const text = match?.[2].replace(NIKUD, "").replace(/\s+/g, " ").trim();
    const at = Number(match?.[1]) - 1;
    if (text && at in texts) texts[at] ??= text;
  }
  return texts;
};

// How alike two texts are, 0 to 1, by the pairs of letters they share. The old
// layer is wrong in a letter here and there, so whole words would not do.
const likeness = (/** @type {string} */ a, /** @type {string} */ b) => {
  const pairs = (/** @type {string} */ text) => Array.from({ length: Math.max(0, text.length - 1) }, (_, i) => text.slice(i, i + 2));
  const left = pairs(b);
  const given = pairs(a);
  const total = given.length + left.length;
  let shared = 0;
  for (const pair of given) {
    const at = left.indexOf(pair);
    if (at < 0) continue;
    shared += 1;
    left.splice(at, 1);
  }
  return total === 0 ? 1 : (2 * shared) / total;
};

// A line with fewer letters than this in the old layer says too little.
const MIN_HINT_LETTERS = 8;
const UNLIKE = 0.2;

/**
 * The lines, by their place, whose answer has nothing in common with what the
 * old layer has there. However broken, the layer shares letters with the print:
 * a right answer measured 0.45 and up, and the opening of פרשת ואתחנן, which
 * the model once recited under that heading in place of the verses printed
 * there, 0 to 0.15.
 *
 * None, when that is more than half of the lines that can be judged: then it is
 * the layer that is wrong — in מקראות גדולות it stands a line off its print — and
 * it can judge nothing.
 * @param {(string | null)[]} texts
 * @param {string[]} hints  from layerTextOf
 * @returns {number[]}
 */
export const doubtfulLines = (texts, hints) => {
  const judged = texts.flatMap((text, i) => (text && letters(hints[i]).length >= MIN_HINT_LETTERS ? [i] : []));
  const unlike = judged.filter((i) => likeness(letters(/** @type {string} */ (texts[i])), letters(hints[i])) < UNLIKE);
  return unlike.length > judged.length / 2 ? [] : unlike;
};

// ── Words ───────────────────────────────────────────────────────────────────

// How wide a word prints, in letters: a ו is half a מ.
const NARROW = /[וזיןג'"׳״.,:;!()[\]|/]/;
const printed = (/** @type {string} */ word) => [...word].reduce((sum, c) => sum + (NARROW.test(c) ? 0.55 : 1), 0);

// A printed word may come out of the picture in pieces (letters spaced out to
// fill a line) and several as one blot (a maqaf, tight setting).
const MAX_PIECES = 8;
const MAX_JOINED = 4;

/**
 * The line's words, each over its own ink, right to left. The words and the
 * blots are walked together, joining whichever makes the widths agree best; a
 * line whose words cannot be fitted to its ink shares the line out by length.
 *
 * @param {string} text
 * @param {Line} line
 * @returns {PlacedWord[]}
 */
export const placeWords = (text, line) => {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const ink = line.words;
  const widths = words.map(printed);
  const inked = ink.reduce((sum, b) => sum + b.w, 0);
  const unit = inked / widths.reduce((sum, w) => sum + w, 0);
  const n = words.length;
  const m = ink.length;

  const span = (/** @type {number} */ from, /** @type {number} */ to) => {
    const x = ink[to - 1].x;
    return { x, w: ink[from].x + ink[from].w - x };
  };
  const cost = Array.from({ length: n + 1 }, () => new Float64Array(m + 1).fill(Infinity));
  /** @type {[number, number][][]} */
  const step = Array.from({ length: n + 1 }, () => []);
  cost[n][m] = 0;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const attempt = (/** @type {number} */ a, /** @type {number} */ b) => {
        if (i + a > n || j + b > m) return;
        let expected = 0;
        for (let k = i; k < i + a; k++) expected += widths[k];
        let actual = 0;
        for (let k = j; k < j + b; k++) actual += ink[k].w;
        // Every join costs a little, so equal counts stay one to one.
        const price = ((expected * unit - actual) / unit) ** 2 + 0.3 * (a + b - 2);
        if (price + cost[i + a][j + b] < cost[i][j]) {
          cost[i][j] = price + cost[i + a][j + b];
          step[i][j] = [a, b];
        }
      };
      for (let b = 1; b <= MAX_PIECES; b++) attempt(1, b);
      for (let a = 2; a <= MAX_JOINED; a++) attempt(a, 1);
    }
  }

  // Several words over one stretch of ink: shared out by their length.
  const share = (/** @type {number} */ from, /** @type {number} */ count, /** @type {{ x: number, w: number }} */ box) => {
    const some = widths.slice(from, from + count);
    const total = some.reduce((sum, w) => sum + w, 0) + 0.5 * (count - 1);
    let edge = box.x + box.w;
    return some.map((w, k) => {
      const wide = (box.w * w) / total;
      edge -= wide;
      const placed = { text: words[from + k], x: Math.round(edge), w: Math.round(wide) };
      edge -= (0.5 * box.w) / total;
      return placed;
    });
  };

  if (m === 0 || cost[0][0] === Infinity) return share(0, n, line);
  const placed = [];
  for (let i = 0, j = 0; i < n;) {
    const [a, b] = step[i][j];
    placed.push(...share(i, a, span(j, j + b)));
    i += a;
    j += b;
  }
  return placed;
};
