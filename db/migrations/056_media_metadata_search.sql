-- The library search finds a lesson by its own details, not only by its
-- transcript (QA 2026-11-29 §2). "שבתאי צבי" found nothing although a lesson
-- is titled with it: the search read only transcript_chunks, and a lesson with
-- no transcript has none. services/transcripts/search.js → searchMetadata now
-- also matches the title, the description, the lecturer and the tag names.
--
-- Hebrew has no stemmer in Postgres, so a whole-word match ('simple' FTS) is
-- not enough for a prefix or part of a phrase; ILIKE covers that, and pg_trgm
-- is what lets an index serve ILIKE '%…%'.
--
-- Plain CREATE INDEX, not CONCURRENTLY: db/migrate.js sends each file as one
-- multi-statement query, which Postgres runs in one implicit transaction, and
-- CONCURRENTLY refuses to run inside one. media_items and tags are small
-- (tens of rows), so the lock lasts milliseconds.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_media_meta_fts ON media_items
  USING GIN (to_tsvector('simple', COALESCE(title, '') || ' ' || COALESCE(description, '') || ' ' || COALESCE(creator_name, '')));

CREATE INDEX IF NOT EXISTS idx_media_title_trgm ON media_items USING GIN (title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_media_description_trgm ON media_items USING GIN (description gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_media_creator_trgm ON media_items USING GIN (creator_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_tags_name_trgm ON tags USING GIN (name gin_trgm_ops);
