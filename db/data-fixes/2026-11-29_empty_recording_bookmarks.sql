-- QA 2026-11-29 §4 — NOT a migration, and not run by `npm run migrate`.
-- For the owner to run by hand, once, after reading it.
--
-- Bookmarks at a moment of a recording saved with no words ("בזמן 0:19"),
-- from before the server required them (lib/validate.js → requireNote).
-- Only those: a mark on a page of a book may have no words by design, and a
-- passage in a book's text keeps its quoted words — neither is touched.
-- Look first:
SELECT b.id, b.user_id, b.media_id, b.timestamp_seconds, m.title
  FROM bookmarks b
  JOIN media_items m ON m.id = b.media_id
 WHERE b.timestamp_seconds IS NOT NULL
   AND btrim(COALESCE(b.note, '')) = '';

-- Then, inside a transaction so the count can be checked before it is kept:
BEGIN;
DELETE FROM bookmarks
 WHERE timestamp_seconds IS NOT NULL
   AND btrim(COALESCE(note, '')) = '';
-- Check the count Postgres printed above, then:
-- COMMIT;   (or ROLLBACK;)
