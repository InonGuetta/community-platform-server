// @ts-check
// Where the lines and the words of a printed page are, read off its picture.
//
// A scanned sefer often carries a text layer from some old OCR program, and the
// obvious thing is to trust its positions and replace only its words. In one of
// the archive's own books (מקראות גדולות) the positions are wrong too — lines
// half a line low, two columns in one box — and a plain scan has no layer at
// all. The ink does not lie about where it is, so this reads the ink.
//
// Coordinates are the picture's pixels, from the top left; `y` is a box's top.
//
// Pure functions over pixels and boxes, no I/O.

/** @typedef {{ x: number, y: number, w: number, h: number }} Box */
/** @typedef {Box & { words: Box[] }} Line */

const right = (/** @type {Box} */ b) => b.x + b.w;
const bottom = (/** @type {Box} */ b) => b.y + b.h;
const rowHeight = (/** @type {{ top: number, bottom: number }} */ r) => r.bottom - r.top;
const median = (/** @type {number[]} */ list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] ?? 0;

const around = (/** @type {Box[]} */ boxes) => {
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return { x, y, w: Math.max(...boxes.map(right)) - x, h: Math.max(...boxes.map(bottom)) - y };
};

// Darker than this is ink. The scans are black on white; a grey edge is neither.
const INK = 140;

/**
 * Every separate blot of ink: a letter, a point, a speck, a ruled line.
 * Runs of dark pixels, joined to the runs they touch in the row above.
 *
 * @param {ArrayLike<number>} rgba  width × height × 4
 * @param {number} width
 * @param {number} height
 * @returns {Box[]}
 */
export const findBlots = (rgba, width, height) => {
  /** @type {number[]} */
  const parent = [];
  const find = (/** @type {number} */ i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  /** @type {number[][]} */
  const boxes = []; // [x1, y1, x2, y2] by label
  /** @type {number[][]} */
  let above = []; // [start, end, label]
  for (let y = 0; y < height; y++) {
    const runs = [];
    let k = 0;
    for (let x = 0; x < width; x++) {
      if (rgba[(y * width + x) * 4] >= INK) continue;
      const start = x;
      while (x < width && rgba[(y * width + x) * 4] < INK) x += 1;
      const end = x - 1;
      let label = -1;
      while (k < above.length && above[k][1] < start - 1) k += 1;
      for (let j = k; j < above.length && above[j][0] <= end + 1; j++) {
        const root = find(above[j][2]);
        if (label === -1) label = root;
        else if (root !== label) {
          parent[root] = label;
          const [a, b] = [boxes[label], boxes[root]];
          boxes[label] = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
        }
      }
      if (label === -1) {
        label = parent.length;
        parent.push(label);
        boxes.push([start, y, end, y]);
      } else {
        const b = boxes[label];
        boxes[label] = [Math.min(b[0], start), b[1], Math.max(b[2], end), y];
      }
      runs.push([start, end, label]);
    }
    above = runs;
  }
  return boxes
    .filter((_, i) => parent[i] === i)
    .map(([x1, y1, x2, y2]) => ({ x: x1, y: y1, w: x2 - x1 + 1, h: y2 - y1 + 1 }));
};

// ── Rows ────────────────────────────────────────────────────────────────────

// Puts a number in its place in a sorted list and returns the list's median:
// sorting a row's letters anew at each one was most of the time this file takes.
const addSorted = (/** @type {number[]} */ sorted, /** @type {number} */ value) => {
  let at = sorted.length;
  while (at > 0 && sorted[at - 1] > value) at -= 1;
  sorted.splice(at, 0, value);
  return sorted[Math.floor(sorted.length / 2)];
};

// Letters standing level are one row. Level is judged by the middle band each
// covers, so a ל that rises and a ק that hangs still belong to their line.
const rowsOf = (/** @type {Box[]} */ letters) => {
  /** @type {{ top: number, bottom: number, tops: number[], bottoms: number[], items: Box[] }[]} */
  const rows = [];
  for (const l of [...letters].sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2))) {
    let best = null;
    let most = 0;
    for (const r of rows.slice(-6)) {
      const shared = Math.min(r.bottom, bottom(l)) - Math.max(r.top, l.y);
      if (shared > most) [best, most] = [r, shared];
    }
    if (best && most >= 0.5 * Math.min(l.h, best.bottom - best.top)) {
      best.items.push(l);
      best.top = addSorted(best.tops, l.y);
      best.bottom = addSorted(best.bottoms, bottom(l));
    } else rows.push({ top: l.y, bottom: bottom(l), tops: [l.y], bottoms: [bottom(l)], items: [l] });
  }
  return rows.map(({ top, bottom: end, items }) => ({ top, bottom: end, items })).sort((a, b) => a.top - b.top);
};

// A row of real letters, without what only looks like one: the vowel points and
// cantillation marks that stand in a row of their own above or below large
// letters, and the second half of a row of broken ones.
const mainRows = (/** @type {ReturnType<typeof rowsOf>} */ rows) => {
  /** @type {typeof rows} */
  const kept = [];
  const tallestFirst = [...rows].sort((a, b) => rowHeight(b) - rowHeight(a));
  for (const row of tallestFirst) {
    const host = kept.find((k) => {
      const apart = Math.max(row.top - k.bottom, k.top - row.bottom);
      // Level with a taller row, in part: the same line, badly printed.
      if (apart < -0.35 * rowHeight(row)) return true;
      return rowHeight(row) < 0.65 * rowHeight(k) && apart < 0.6 * rowHeight(k);
    });
    if (!host) kept.push(row);
    else if (Math.min(host.bottom, row.bottom) - Math.max(host.top, row.top) > 0.35 * rowHeight(row)) host.items.push(...row.items);
  }
  return joinHalves(kept.sort((a, b) => a.top - b.top));
};

// A line of broken type can come out as two thin rows, one on the other. Two
// real lines, with the space between them, are far taller than one.
const joinHalves = (/** @type {ReturnType<typeof rowsOf>} */ rows) => {
  /** @type {typeof rows} */
  const out = [];
  rows.forEach((row, i) => {
    const before = out[out.length - 1];
    const usual = median(rows.slice(Math.max(0, i - 4), i + 5).map(rowHeight));
    if (before && Math.max(before.bottom, row.bottom) - before.top <= 1.3 * usual) {
      before.items = [...before.items, ...row.items];
      before.bottom = Math.max(before.bottom, row.bottom);
    } else out.push({ ...row });
  });
  return out;
};

// Letters of a row closer than a word space are one word. Right to left.
const WORD_SPACE = 0.33;
const wordsOf = (/** @type {Box[]} */ letters, /** @type {number} */ size) => {
  /** @type {Box[][]} */
  const words = [];
  let edge = Infinity;
  for (const l of [...letters].sort((a, b) => right(b) - right(a))) {
    if (words.length > 0 && edge - right(l) < WORD_SPACE * size) words[words.length - 1].push(l);
    else words.push([l]);
    edge = words[words.length - 1].length === 1 ? l.x : Math.min(edge, l.x);
  }
  return words.map(around);
};

// Dirt on the paper beside a line: something thinner than a letter, standing far
// from the last word.
const withoutSpecks = (/** @type {Box[]} */ words, /** @type {number} */ size) => {
  const kept = [...words];
  const dirt = (/** @type {Box} */ end, /** @type {number} */ gap) => end.w < 0.35 * size && gap > 2.5 * size;
  while (kept.length > 1 && dirt(kept[kept.length - 1], kept[kept.length - 2].x - right(kept[kept.length - 1]))) kept.pop();
  while (kept.length > 1 && dirt(kept[0], kept[0].x - right(kept[1]))) kept.shift();
  return kept;
};

// ── Columns ─────────────────────────────────────────────────────────────────
//
// A wide gap in one line proves nothing: justified lines are full of them. A
// gap standing at the SAME place through several lines is the space between two
// columns. Four lines of a small type can leave one by chance; five have not —
// and neither have three, when the gap is far wider than a word space: the two
// or three verses at the head of a page of commentary, beside their Onkelos.
const MIN_COLUMN_ROWS = 5;
const MIN_WIDE_COLUMN_ROWS = 3;

/** @param {Box[]} boxes @param {number} from @param {number} to */
const gapsOf = (boxes, from, to) => {
  const gaps = [];
  let at = from;
  for (const b of [...boxes].sort((a, c) => a.x - c.x)) {
    if (b.x > at) gaps.push([at, b.x]);
    at = Math.max(at, right(b));
  }
  if (at < to) gaps.push([at, to]);
  return gaps;
};

const overlap = (/** @type {number[][]} */ a, /** @type {number[][]} */ b, /** @type {number} */ min) => {
  const out = [];
  for (const [a1, a2] of a) {
    for (const [b1, b2] of b) {
      const lo = Math.max(a1, b1);
      const hi = Math.min(a2, b2);
      if (hi - lo >= min) out.push([lo, hi]);
    }
  }
  return out;
};

/**
 * Where the two columns on either side of `cut` begin and end, or null when
 * they are not columns.
 *
 * Both sides must hold lines — an indented paragraph leaves the same place empty
 * too, with nothing beyond it — and the lines must end there flush. Word spaces
 * that happen to stand one under another leave a ragged gap; a column has an edge.
 *
 * @param {Box[]} inside @param {number} cut @param {number} size
 * @param {boolean} followed  whether the page goes on below the gap
 * @returns {{ top: number, bottom: number } | null}
 */
const columnSpan = (inside, cut, size, followed) => {
  const ends = (/** @type {Box[]} */ side, /** @type {(items: Box[]) => number} */ edge) =>
    mainRows(rowsOf(side)).map((row) => ({ top: row.top, bottom: row.bottom, w: around(row.items).w, edge: edge(row.items) }));
  const rightSide = inside.filter((l) => l.x >= cut);
  const leftSide = inside.filter((l) => right(l) <= cut);
  const layRight = () => ends(rightSide, (items) => Math.min(...items.map((l) => l.x)));
  const layLeft = () => ends(leftSide, (items) => Math.max(...items.map(right)));
  // Nearly every gap asked about is no column, most often for want of lines on
  // one side: lay out the smaller side first and stop there when it is short.
  const rightFirst = rightSide.length <= leftSide.length;
  const smaller = rightFirst ? layRight() : layLeft();
  if (smaller.length < MIN_WIDE_COLUMN_ROWS) return null;
  const larger = rightFirst ? layLeft() : layRight();
  let onRight = rightFirst ? smaller : larger;
  let onLeft = rightFirst ? larger : smaller;
  const enough = (/** @type {number} */ rows) => onRight.length >= rows && onLeft.length >= rows;
  if (!enough(MIN_WIDE_COLUMN_ROWS)) return null;
  const rightEdge = median(onRight.map((l) => l.edge));
  const leftEdge = median(onLeft.map((l) => l.edge));
  const gap = rightEdge - leftEdge;
  // Wider than the spaces between words, which justified lines stretch.
  if (gap < 0.85 * size) return null;
  const type = Math.max(size, median(inside.map((l) => l.h)));
  const rows = gap >= Math.max(1.8 * size, 1.2 * type) ? MIN_WIDE_COLUMN_ROWS : MIN_COLUMN_ROWS;
  if (!enough(rows)) return null;
  // A list's bullets or numbers stand in a column too, and belong to its lines.
  if ([onRight, onLeft].some((side) => median(side.map((l) => l.w)) < 4 * type)) return null;

  // Full lines just above and just below: a letter of theirs stands in the gap,
  // or a word space of theirs does, and that is narrower.
  const level = (/** @type {{ top: number, bottom: number }} */ a, /** @type {{ top: number, bottom: number }} */ b) =>
    a.top < b.bottom && a.bottom > b.top;
  const crossing = inside.filter((l) => l.x < cut && right(l) > cut).map((l) => ({ top: l.y, bottom: bottom(l) }));
  const isFull = (/** @type {typeof onRight[0] | undefined} */ row) => {
    if (!row) return false;
    const beside = onLeft.find((l) => level(l, row));
    return crossing.some((l) => level(l, row)) || Boolean(beside && row.edge - beside.edge < 0.65 * gap);
  };
  let top = -Infinity;
  let until = Infinity;
  while (isFull(onRight[0])) {
    const full = onRight[0];
    top = full.bottom;
    onRight = onRight.slice(1);
    onLeft = onLeft.filter((l) => l.top >= full.bottom || (!level(l, full) && l.top > full.top));
  }
  while (isFull(onRight.at(-1))) {
    const full = /** @type {typeof onRight[0]} */ (onRight.at(-1));
    until = full.top;
    onRight = onRight.slice(0, -1);
    onLeft = onLeft.filter((l) => l.bottom <= full.top || (!level(l, full) && l.top < full.top));
  }
  // The heading of what follows, standing alone above it.
  const last = onRight.at(-1);
  if (followed && last && last.edge - rightEdge > 2 * size && !onLeft.some((l) => level(l, last))) {
    until = last.top;
    onRight = onRight.slice(0, -1);
  }
  // Full lines among them: chance, not a column.
  if (onRight.filter(isFull).length > 0.1 * onRight.length) return null;
  const flush = (/** @type {typeof onRight} */ side, /** @type {number} */ edge) => {
    const ending = side.filter((l) => Math.abs(l.edge - edge) <= 0.3 * size).length;
    return ending >= rows && ending >= 0.6 * side.length;
  };
  if (!flush(onRight, rightEdge) || !flush(onLeft, leftEdge)) return null;

  const first = Math.min(onRight[0].top, onLeft[0].top);
  return { top: top === -Infinity ? first - size : (top + first) / 2, bottom: until };
};

/**
 * The stretches of the page set in two columns: { top, bottom, cut }.
 * Looked for in thin bands rather than in lines, because the two sides are
 * often set in different sizes and their lines do not stand level.
 *
 * @param {Box[]} letters
 * @param {number} size  the height of an ordinary letter on this page
 */
const findColumns = (letters, size) => {
  const page = around(letters);
  // Bands one letter high.
  const bands = [];
  for (let top = page.y; top < bottom(page); top += size) {
    const inside = letters.filter((l) => l.y < top + size && bottom(l) > top);
    bands.push({ top, free: gapsOf(inside, page.x, right(page)) });
  }
  // Whole lines, and not only the letters that hang into the first band.
  const between = (/** @type {number} */ top, /** @type {number} */ until) =>
    letters.filter((l) => bottom(l) > top - 0.5 * size && l.y < until + 0.5 * size);
  const found = [];
  for (let i = 0; i < bands.length;) {
    // Each gap followed down to where it closes. One by one: a margin stays
    // open long after the gap between two columns has ended.
    let open = bands[i].free;
    const ended = [];
    let end = i + 1;
    for (; open.length > 0; end++) {
      const next = end < bands.length ? overlap(open, bands[end].free, 0.5 * size) : [];
      ended.push(...open.filter((gap) => !next.some((n) => n[0] < gap[1] && n[1] > gap[0])).map(([lo, hi]) => ({ cut: (lo + hi) / 2, end })));
      open = next;
    }
    // The longest gap that really divides two columns — asked of each in turn,
    // and no further than the first that does.
    let column = null;
    for (const gap of ended.filter((g) => g.end - i >= MIN_WIDE_COLUMN_ROWS).sort((x, y) => y.end - x.end)) {
      const span = columnSpan(between(bands[i].top, bands[gap.end - 1].top + size), gap.cut, size, gap.end < bands.length);
      if (span) {
        column = { ...gap, span };
        break;
      }
    }
    if (!column) {
      i += 1;
      continue;
    }
    found.push({
      top: Math.max(column.span.top, found.at(-1)?.bottom ?? -Infinity),
      bottom: Math.min(column.span.bottom - 1, bands[column.end - 1].top + size),
      cut: column.cut,
    });
    i = column.end;
  }
  return found;
};

/**
 * The printed lines in reading order — down the page, and where it divides into
 * columns, the right one whole and then the left — each with its words, right
 * to left.
 *
 * @param {Box[]} blots
 * @returns {Line[]}
 */
export const findLines = (blots) => {
  // A letter: not a speck, not a ruled line, not a picture.
  const plausible = blots.filter((b) => b.h >= 8 && b.h <= 120 && b.w <= 200 && b.w / b.h < 6);
  if (plausible.length < 10) return [];
  const size = median(plausible.map((b) => b.h));
  const letters = plausible.filter((b) => b.h >= 0.55 * size);
  const columns = findColumns(letters, size);

  const linesIn = (/** @type {Box[]} */ some) =>
    mainRows(rowsOf(some))
      .map((row) => {
        const own = median(row.items.map((l) => l.h));
        const words = withoutSpecks(wordsOf(row.items, own), own);
        return { ...around(words), y: row.top, h: row.bottom - row.top, words };
      })
      .filter((l) => l.w >= 0.6 * size);

  const middle = (/** @type {Box} */ b) => b.y + b.h / 2;
  const lines = [];
  let at = -Infinity;
  for (const c of [...columns, null]) {
    const until = c ? c.top : Infinity;
    lines.push(...linesIn(letters.filter((l) => middle(l) >= at && middle(l) < until)));
    if (!c) break;
    const block = letters.filter((l) => middle(l) >= c.top && middle(l) < c.bottom);
    for (const side of [block.filter((l) => l.x + l.w / 2 > c.cut), block.filter((l) => l.x + l.w / 2 <= c.cut)]) {
      lines.push(...linesIn(side));
    }
    at = c.bottom;
  }
  return lines;
};
