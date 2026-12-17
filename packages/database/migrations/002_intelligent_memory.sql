-- Phase 2: intelligent memory.
-- Categories, entities, relationships with provenance, embeddings, duplicate
-- detection and richer version history.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Categories: one registry per user. Extraction reuses an existing category
-- when its slug matches, otherwise a new one is created.
CREATE TABLE IF NOT EXISTS categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, slug)
);

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS category_id UUID REFERENCES categories(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS summary TEXT,
  ADD COLUMN IF NOT EXISTS occurred_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS content_hash TEXT,
  ADD COLUMN IF NOT EXISTS embedding vector(768),
  ADD COLUMN IF NOT EXISTS embedding_model TEXT,
  ADD COLUMN IF NOT EXISTS processing_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (processing_status IN ('pending', 'complete', 'failed', 'skipped')),
  ADD COLUMN IF NOT EXISTS processing_error TEXT,
  ADD COLUMN IF NOT EXISTS processed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS api_key_id UUID REFERENCES api_keys(id) ON DELETE SET NULL;

-- Move the old free-text category column into the categories table.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'memories' AND column_name = 'category'
  ) THEN
    INSERT INTO categories (user_id, name, slug)
    SELECT DISTINCT ON (user_id, slug) user_id, name, slug
    FROM (
      SELECT user_id, trim(category) AS name,
             trim(both '-' FROM regexp_replace(lower(trim(category)), '[^[:alnum:]]+', '-', 'g')) AS slug
      FROM memories
      WHERE category IS NOT NULL AND trim(category) <> ''
    ) c
    WHERE slug <> ''
    ON CONFLICT (user_id, slug) DO NOTHING;

    UPDATE memories m SET category_id = c.id
    FROM categories c
    WHERE c.user_id = m.user_id
      AND m.category IS NOT NULL
      AND c.slug = trim(both '-' FROM regexp_replace(lower(trim(m.category)), '[^[:alnum:]]+', '-', 'g'));

    ALTER TABLE memories DROP COLUMN category;
  END IF;
END $$;

-- Exact-duplicate fingerprint: sha256 of trimmed, whitespace-collapsed, lowercased content.
UPDATE memories
SET content_hash = encode(sha256(convert_to(lower(regexp_replace(trim(content), '\s+', ' ', 'g')), 'UTF8')), 'hex')
WHERE content_hash IS NULL;

CREATE INDEX IF NOT EXISTS memories_user_hash_idx ON memories(user_id, content_hash) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS memories_category_idx ON memories(category_id);
CREATE INDEX IF NOT EXISTS memories_user_occurred_idx ON memories(user_id, occurred_at) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS memories_tags_idx ON memories USING GIN (tags);
-- Semantic search is an exact per-user scan (user_id index + ORDER BY distance).
-- That is correct and fast for personal-scale data; an HNSW index with
-- filtered/iterative scans can be added when a single user's memory grows large.

-- Entities: people, places, organizations, events, projects, objects, concepts.
-- The user themself is a single entity of type 'self'.
CREATE TABLE IF NOT EXISTS entities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('self', 'person', 'place', 'organization', 'event', 'project', 'object', 'concept', 'other')),
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  aliases TEXT[] NOT NULL DEFAULT '{}',
  description TEXT,
  attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
  merged_into_id UUID REFERENCES entities(id) ON DELETE SET NULL,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS entities_user_type_name_uq ON entities(user_id, type, normalized_name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS entities_one_self_per_user_uq ON entities(user_id) WHERE type = 'self' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS entities_aliases_idx ON entities USING GIN (aliases);
CREATE INDEX IF NOT EXISTS entities_name_trgm_idx ON entities USING GIN (normalized_name gin_trgm_ops);

-- Which memories mention which entities.
CREATE TABLE IF NOT EXISTS memory_entities (
  memory_id UUID NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (memory_id, entity_id)
);

CREATE INDEX IF NOT EXISTS memory_entities_entity_idx ON memory_entities(entity_id);

-- Directed edges between entities, e.g. me -participated_in-> Hackathon.
CREATE TABLE IF NOT EXISTS relationships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  target_entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  description TEXT,
  confidence REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (source_entity_id <> target_entity_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS relationships_edge_uq ON relationships(user_id, source_entity_id, target_entity_id, type);
CREATE INDEX IF NOT EXISTS relationships_source_idx ON relationships(source_entity_id);
CREATE INDEX IF NOT EXISTS relationships_target_idx ON relationships(target_entity_id);

-- Provenance: every memory that asserted a relationship. A relationship whose
-- source memories are all deleted is hidden from reads.
CREATE TABLE IF NOT EXISTS relationship_sources (
  relationship_id UUID NOT NULL REFERENCES relationships(id) ON DELETE CASCADE,
  memory_id UUID NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (relationship_id, memory_id)
);

CREATE INDEX IF NOT EXISTS relationship_sources_memory_idx ON relationship_sources(memory_id);

-- Version history with change type, acting API key and a snapshot of the previous state.
ALTER TABLE memory_history
  ADD COLUMN IF NOT EXISTS version INTEGER,
  ADD COLUMN IF NOT EXISTS change_type TEXT NOT NULL DEFAULT 'updated'
    CHECK (change_type IN ('created', 'updated', 'deleted', 'reprocessed')),
  ADD COLUMN IF NOT EXISTS api_key_id UUID REFERENCES api_keys(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS snapshot JSONB;

UPDATE memory_history SET change_type = 'created' WHERE previous_content IS NULL AND change_type = 'updated';

CREATE INDEX IF NOT EXISTS memory_history_memory_idx ON memory_history(memory_id, created_at);
