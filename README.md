# Pocket Brain

A personal memory service that any AI assistant can connect to. You save memories over a REST API; Pocket Brain extracts the people, places, events and projects in them, links them into a knowledge graph, and returns relevant context when an assistant asks.

Built with Bun, Fastify, PostgreSQL + pgvector and Gemini. See `pocket_brain_docs.pdf` for the full design and roadmap.

| Roadmap phase | Status |
| --- | --- |
| 1. Foundation: accounts, API keys, memory CRUD, REST API, per-user isolation | Done |
| 2. Intelligent memory: extraction, entities, categories, relationships, duplicates, versioning | Done |
| 3. Retrieval: keyword + vector + relationship search, context bundles, ranking | Keyword search only |
| 4-7. Multimedia, MCP server, local agent, advanced intelligence | Not started |

## Requirements

- Bun
- PostgreSQL 17+ with the **pgvector** extension (Fedora: `sudo dnf install pgvector`), or the Docker Compose file below
- A Gemini API key (optional: without one, memories are saved but not processed)

## Setup

Copy `.env.example` to `.env` and fill it in:

```env
PORT=3000
DATABASE_URL=postgresql://pocket_brain:your-password@localhost:5432/pocket_brain
JWT_SECRET=at-least-32-random-characters       # openssl rand -base64 48
AI_PROVIDER=gemini                             # or "none"
GEMINI_API_KEY=your-gemini-api-key
GEMINI_MODEL=gemini-3.5-flash-lite             # extraction
GEMINI_EMBEDDING_MODEL=gemini-embedding-2      # 768-dimension embeddings
```

Never commit `.env`. The server refuses to start without `DATABASE_URL` and a strong `JWT_SECRET`.

Or start Postgres (with pgvector) and Redis in Docker:

```bash
docker compose -f infra/docker/compose.yaml up -d
```

Apply database migrations (safe to re-run; it applies only new files from `packages/database/migrations`):

```bash
bun run db:migrate
```

Run the API:

```bash
bun run dev
```

```bash
curl http://localhost:3000/health
```

## Authentication

```bash
# Register (or log in at /api/auth/login with the same body minus display_name)
curl -X POST http://localhost:3000/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"a-secure-password","display_name":"You"}'

# Create an API key for an AI client with the returned JWT
curl -X POST http://localhost:3000/api/auth/api-keys \
  -H 'Authorization: Bearer <JWT>' -H 'Content-Type: application/json' \
  -d '{"name":"My assistant"}'
```

Use the returned `pb_...` key as `Authorization: Bearer <API_KEY>`. Every memory records which key created or changed it.

## How a memory is processed

When you save a memory, Pocket Brain runs the pipeline from section 8 of the design doc. The AI only *proposes*; deterministic code validates the proposal and does all matching and writes.

1. **Exact duplicate check**: the same text (ignoring case and spacing) is not stored twice; you get the existing memory back with `status: "duplicate"`.
2. **Embedding**: the text is embedded for semantic search and near-duplicate detection.
3. **Extraction** (Gemini): title, one-line summary, category, tags, date, entities and relationships. The model is told your existing categories and best-known entities so it reuses them.
4. **Classification**: the category is matched to your existing categories by name, ignoring case and spacing ("work", "Work ", "WORK" are one category). If none matches, a new category is created. The response says which happened: `processing.category.created`.
5. **Entity matching**: each person, place, organization, event or project is matched to an existing entity by name or alias, or created. Nicknames become aliases, so "Ronny" finds "Rahul Sharma". You ("I", "me") are a single `self` entity.
6. **Relationships**: directed edges such as `me -participated_in-> Smart India Hackathon`, each recording which memories assert it. Deleting a memory hides the relationships only it asserted.
7. **Near duplicates**: memories with ≥ 0.9 similarity are listed in `processing.possible_duplicates`. They are flagged, never merged automatically.
8. **Storage**: your original text is always kept. AI values only fill empty fields, so a title, category or date you set is never overwritten. Edits bump `version` and are kept in history.

If the AI is unavailable the memory is still saved with `processing_status: "failed"` (or `"skipped"` with no AI configured); `POST /api/memories/:id/reprocess` runs the pipeline again.

## API

All endpoints except `/health`, register and login need `Authorization: Bearer <JWT or API key>`. Every query is scoped to the caller's own data.

### Memories

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/memories` | `?limit&offset&category&tag&status` |
| `POST` | `/api/memories` | 201 created, 200 duplicate, 202 when `wait: false` |
| `GET` | `/api/memories/:id` | includes linked entities |
| `PATCH` | `/api/memories/:id` | changing `content` re-runs the pipeline; `null` clears a field |
| `DELETE` | `/api/memories/:id` | soft delete, recorded in history |
| `GET` | `/api/memories/:id/history` | every version with change type and API key |
| `POST` | `/api/memories/:id/reprocess` | body `{ "extract": true, "wait": true }` |
| `POST` | `/api/memories/search` | `{ "query", "limit" }` keyword search |
| `POST` | `/api/memories/context` | `{ "query", "limit" }` compact context for an assistant |

```bash
curl -X POST http://localhost:3000/api/memories \
  -H 'Authorization: Bearer <API_KEY>' -H 'Content-Type: application/json' \
  -d '{"content":"Last Saturday I joined the Smart India Hackathon in Kolkata with Rahul Sharma. We won second place."}'
```

Body fields: `content` (required), `title`, `category`, `tags`, `source`, `metadata`, `occurred_at` (ISO date), `extract` (default `true`; `false` skips extraction but still embeds), `wait` (default `true`; extraction takes about 5-10 seconds, `false` returns at once and processes in the background).

The response contains the stored `memory` and a `processing` report: the category (and whether it was new), the entities (new or matched), the relationships, possible duplicates and the raw extraction.

### Categories, entities and relationships

| Method | Path | Notes |
| --- | --- | --- |
| `GET` `POST` | `/api/categories` | list with memory counts / create |
| `PATCH` `DELETE` | `/api/categories/:id` | rename; deleting keeps the memories, uncategorised |
| `GET` | `/api/entities` | `?type=person&q=rahul&limit&offset` |
| `GET` | `/api/entities/:id` | entity with relationships and memories |
| `PATCH` `DELETE` | `/api/entities/:id` | fix a name, type, aliases or description; delete a wrong one |
| `POST` | `/api/entities/:id/merge` | `{ "into": "<entity id>" }` folds a duplicate into another |
| `GET` | `/api/relationships` | `?entity_id&type&limit&offset` |
| `DELETE` | `/api/relationships/:id` | |
| `GET` | `/mcp/tools` | tool discovery for MCP-style clients |

## Tests

Unit tests run anywhere:

```bash
bun test
```

Integration tests need a disposable PostgreSQL with pgvector. Each run creates its own new database next to `TEST_DATABASE_URL` (whose name must end in `_test`) and never touches existing data; they use a scripted fake AI, so no API calls are made.

```bash
docker run -d --rm --name pocket-brain-test-db -e POSTGRES_USER=pocket_brain -e POSTGRES_PASSWORD=pocket_brain -e POSTGRES_DB=pocket_brain_test -p 127.0.0.1:5433:5432 pgvector/pgvector:pg17
```

```bash
TEST_DATABASE_URL=postgresql://pocket_brain:pocket_brain@127.0.0.1:5433/pocket_brain_test bun test
```

Stopping the container (`docker stop pocket-brain-test-db`) deletes it and every test database in it.
