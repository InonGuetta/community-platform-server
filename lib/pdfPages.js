// @ts-check
// A PDF's pages as pictures, with the text layer each already carries — what
// the book scan (services/transcripts/bookScan.js) reads.
//
// The pictures are PAGE_WIDTH wide whatever the size of the paper: wide enough
// to read the small type of a commentary, and one number for lib/pageLayout.js
// to think in.
import { createRequire } from "node:module";
import path from "node:path";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

export const PAGE_WIDTH = 1600;

// Above this a picture of a grey or coloured page goes as JPEG: the PNG of one
// is megabytes, and nothing readable is lost.
const MAX_PNG_BYTES = 1_500_000;

// The decoders and fonts that pdf.js loads by path: without `wasm` a scan kept
// as JPEG 2000 or JBIG2 draws blank.
const assets = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
const asset = (/** @type {string} */ dir) => `${path.join(assets, dir).replaceAll(path.sep, "/")}/`;

// The numbers drawn beside the lines, in a font that comes with pdf.js: a server
// in a container often has none of its own, and text in no font draws nothing.
const NUMBER_FONT = "PageNumbers";
GlobalFonts.registerFromPath(path.join(assets, "standard_fonts", "LiberationSans-Bold.ttf"), NUMBER_FONT);

/** @typedef {import("./pageLayout.js").Box} Box */
/**
 * @typedef {{ text: string, x: number, y: number, w: number, h: number }} LayerItem
 *   a piece of the PDF's own text layer, in the picture's pixels; `y` is its baseline
 * @typedef {object} PageImage
 * @property {Uint8ClampedArray} rgba
 * @property {number} width
 * @property {number} height
 * @property {LayerItem[]} layer
 * @property {(lines: Box[]) => Promise<{ image: Buffer, mime: string }>} numbered
 *   the picture, with each line's number in red at its right
 */

/** @param {Buffer} buffer  the PDF */
export const openPdf = async (buffer) => {
  const task = getDocument({
    data: new Uint8Array(buffer),
    verbosity: 0,
    wasmUrl: asset("wasm"),
    cMapUrl: asset("cmaps"),
    cMapPacked: true,
    standardFontDataUrl: asset("standard_fonts"),
  });
  const pdf = await task.promise;

  return {
    pageCount: pdf.numPages,

    /** @param {number} number  from 1 @returns {Promise<PageImage>} */
    page: async (number) => {
      const page = await pdf.getPage(number);
      const viewport = page.getViewport({ scale: PAGE_WIDTH / page.getViewport({ scale: 1 }).width });
      const width = Math.round(viewport.width);
      const height = Math.round(viewport.height);
      const canvas = createCanvas(width, height);
      const context = canvas.getContext("2d");
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      await page.render(/** @type {any} */ ({ canvasContext: context, viewport })).promise;

      /** @type {LayerItem[]} */
      const layer = [];
      for (const item of (await page.getTextContent()).items) {
        if (!("str" in item) || !item.str.trim()) continue;
        const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
        layer.push({ text: item.str.trim(), x, y, w: item.width * viewport.scale, h: item.height * viewport.scale });
      }
      page.cleanup();

      return {
        rgba: context.getImageData(0, 0, width, height).data,
        width,
        height,
        layer,
        numbered: async (lines) => {
          context.fillStyle = "#ff0000";
          context.font = `22px ${NUMBER_FONT}`;
          lines.forEach((l, i) => context.fillText(String(i + 1), l.x + l.w + 4, l.y + l.h - 4));
          const png = await canvas.encode("png");
          return png.length <= MAX_PNG_BYTES
            ? { image: png, mime: "image/png" }
            : { image: await canvas.encode("jpeg", 85), mime: "image/jpeg" };
        },
      };
    },

    close: () => task.destroy(),
  };
};
