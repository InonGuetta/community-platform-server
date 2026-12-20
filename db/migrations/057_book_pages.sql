-- "סריקת הספר" (PRD PIPE-14): the text of a printed book's pages, read off
-- their pictures, with the place of every word — so that highlighting the print
-- in the reader and copying gives the right words.
--
-- ── Why not the PDF's own text layer ────────────────────────────────────────
--
-- Most scanned sefarim carry one, made by an old OCR program. It is what the
-- reader selected from and what the search, the summary and the chat were fed,
-- and in Torah Temima three words in four of it are wrong
-- (transcripts.text_quality, migration 033). The PDF itself is never changed:
-- this is a second, better layer kept beside it.
--
-- ── book_pages ──────────────────────────────────────────────────────────────
--
-- One row per page, written as each is read — a scan of 547 pages that stops in
-- the middle goes on from where it stopped instead of paying again. `model` is
-- who read it: asking for a scan after the model was changed in
-- lib/aiModels.js reads again the pages the old one read.
--
-- `lines` is in reading order, [{ y, h, words: [[text, x, w], …] }, …], in the
-- pixels of a picture `width` × `height`. One JSON value rather than a row per
-- word: a page is only ever read whole, and a book is a quarter of a million
-- words.
--
-- ON DELETE CASCADE: the pages are the book's, and go with it. Nothing
-- references this table.
CREATE TABLE IF NOT EXISTS book_pages (
  media_id    INT         NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  page_number INT         NOT NULL,
  model       VARCHAR(60) NOT NULL,
  width       INT         NOT NULL,
  height      INT         NOT NULL,
  lines       JSONB       NOT NULL,
  scanned_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Also the index the foreign key needs: media_id leads it.
  PRIMARY KEY (media_id, page_number)
);

-- The same three columns every on-demand AI action has (migration 039), and how
-- far it is: a book takes minutes, and "נסרקו 120 מתוך 547" is the difference
-- between waiting and wondering. `book_scan_model` is the model of the last scan,
-- which is how the page knows a better one has been named since.
ALTER TABLE transcripts ADD COLUMN IF NOT EXISTS book_scan_status VARCHAR(20);
ALTER TABLE transcripts ADD COLUMN IF NOT EXISTS book_scan_error TEXT;
ALTER TABLE transcripts ADD COLUMN IF NOT EXISTS book_scan_requested_at TIMESTAMPTZ;
ALTER TABLE transcripts ADD COLUMN IF NOT EXISTS book_scan_pages INT;
ALTER TABLE transcripts ADD COLUMN IF NOT EXISTS book_scan_done INT;
ALTER TABLE transcripts ADD COLUMN IF NOT EXISTS book_scan_model VARCHAR(60);
