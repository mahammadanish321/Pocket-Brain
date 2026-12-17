# Pocket Brain

A cloud-ready personal memory MVP with PostgreSQL persistence, REST APIs, API keys, JWT login, memory history, Gemini-assisted extraction, keyword search, and MCP-style tool discovery.

## Requirements

- Bun
- PostgreSQL
- Redis optional for the MVP
- Gemini API key

## Environment

Copy `.env.example` to `.env` and set local values:

```env
PORT=3000
DATABASE_URL=postgresql://pocket_brain:your-password@localhost:5432/pocket_brain
REDIS_URL=redis://localhost:6379
AI_PROVIDER=gemini
GEMINI_API_KEY=your-gemini-api-key
GEMINI_MODEL=gemini-3.5-flash-lite
JWT_SECRET=change-this-before-production
```

Never commit `.env`.

## Database setup

```bash
psql "$DATABASE_URL" -f packages/database/migrations/001_initial.sql
```

## Run

```bash
bun run dev
```

Health:

```bash
curl http://localhost:3000/health
```

## Authentication

Register:

```bash
curl -X POST http://localhost:3000/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"a-secure-password","display_name":"You"}'
```

Login:

```bash
curl -X POST http://localhost:3000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"a-secure-password"}'
```

Create an API key with the returned JWT:

```bash
curl -X POST http://localhost:3000/api/auth/api-keys \
  -H 'Authorization: Bearer <JWT>' \
  -H 'Content-Type: application/json' \
  -d '{"name":"Mylo"}'
```

Use the returned `pb_...` key as `Authorization: Bearer <API_KEY>`.

## Memory API

- `GET /api/memories`
- `POST /api/memories`
- `GET /api/memories/:id`
- `PATCH /api/memories/:id`
- `DELETE /api/memories/:id`
- `POST /api/memories/search`
- `POST /api/memories/context`
- `GET /mcp/tools`

Save a memory:

```bash
curl -X POST http://localhost:3000/api/memories \
  -H 'Authorization: Bearer <API_KEY>' \
  -H 'Content-Type: application/json' \
  -d '{"content":"I prefer concise TypeScript solutions.","extract":false}'
```

Search memories:

```bash
curl -X POST http://localhost:3000/api/memories/search \
  -H 'Authorization: Bearer <API_KEY>' \
  -H 'Content-Type: application/json' \
  -d '{"query":"TypeScript","limit":10}'
```

Retrieve compact context:

```bash
curl -X POST http://localhost:3000/api/memories/context \
  -H 'Authorization: Bearer <API_KEY>' \
  -H 'Content-Type: application/json' \
  -d '{"query":"coding preferences","limit":8}'
```
