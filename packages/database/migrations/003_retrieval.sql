-- Phase 3: retrieval.
-- A weighted full-text vector (title > summary/tags > content) and a trigram
-- index for substring matches. Semantic search uses memories.embedding (002).

-- array_to_string is only STABLE; generated columns need an IMMUTABLE expression.
CREATE OR REPLACE FUNCTION pb_tags_text(tags TEXT[]) RETURNS TEXT
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$ SELECT coalesce(array_to_string(tags, ' '), '') $$;

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS search_vector tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(summary, '')), 'B') ||
    setweight(to_tsvector('english', pb_tags_text(tags)), 'B') ||
    setweight(to_tsvector('english', content), 'C')
  ) STORED;

DROP INDEX IF EXISTS memories_search_idx;
CREATE INDEX IF NOT EXISTS memories_search_vector_idx ON memories USING GIN (search_vector);
CREATE INDEX IF NOT EXISTS memories_content_trgm_idx ON memories USING GIN (content gin_trgm_ops);
CREATE INDEX IF NOT EXISTS memory_entities_memory_idx ON memory_entities(memory_id);
