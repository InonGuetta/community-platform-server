-- QA 2026-11-29 §7 — NOT a migration, and not run by `npm run migrate`.
-- For the owner to run by hand, once, after reading it.
--
-- Titles and descriptions stored with spaces around them, from before the
-- server trimmed them (lib/validate.js → requireMediaTitle / trimmedText).
-- Look first:
SELECT id, '[' || title || ']' AS title
  FROM media_items
 WHERE title <> btrim(title)
    OR description <> btrim(description);

-- Then, inside a transaction so it can be checked before it is kept:
BEGIN;
UPDATE media_items
   SET title = btrim(title),
       description = btrim(description)
 WHERE title <> btrim(title)
    OR description <> btrim(description);
-- Check the count Postgres printed above, then:
-- COMMIT;   (or ROLLBACK;)
