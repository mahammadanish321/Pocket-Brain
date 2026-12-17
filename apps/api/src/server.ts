import Fastify from "fastify";
import cors from "@fastify/cors";
import { z, ZodError } from "zod";
import { sql } from "./db";
import { authenticate, createJwt, hashPassword, verifyPassword, toApiKey } from "./auth";
import { memoryRepository } from "./memories/memory.repository";
import { extractMemory } from "./gemini";

const app = Fastify({ logger: true });
await app.register(cors, { origin: true });

const registerSchema = z.object({ email: z.string().email(), password: z.string().min(8), display_name: z.string().optional() });
const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1) });
const memorySchema = z.object({
  title: z.string().optional(), content: z.string().min(1), category: z.string().optional(),
  tags: z.array(z.string()).optional(), source: z.string().optional(), metadata: z.record(z.string(), z.unknown()).optional(), extract: z.boolean().optional(),
});

app.setErrorHandler((error: Error & { statusCode?: number; validation?: unknown }, request, reply) => {
  if (error.message === "UNAUTHORIZED") return reply.code(401).send({ error: "Unauthorized" });
  if (error instanceof ZodError) return reply.code(400).send({ error: "Invalid request", details: error.issues });
  if (error.validation) return reply.code(400).send({ error: "Invalid request", details: error.validation });
  if (error.statusCode && error.statusCode < 500) return reply.code(error.statusCode).send({ error: error.message });
  request.log.error(error);
  return reply.code(500).send({ error: "Internal server error" });
});

app.get("/health", async (_request, reply) => {
  try {
    await sql`SELECT 1`;
    return { status: "ok", service: "pocket-brain-api", database: "connected" };
  } catch {
    return reply.code(503).send({ status: "degraded", service: "pocket-brain-api", database: "unreachable" });
  }
});

app.post("/api/auth/register", async (request, reply) => {
  const input = registerSchema.parse(request.body);
  const passwordHash = await hashPassword(input.password);
  const [existing] = await sql<{ id: string }[]>`SELECT id FROM users WHERE email = ${input.email.toLowerCase()} LIMIT 1`;
  if (existing) return reply.code(409).send({ error: "Email already registered" });
  const [user] = await sql<{ id: string; email: string }[]>`
    INSERT INTO users (email, password_hash, display_name)
    VALUES (${input.email.toLowerCase()}, ${passwordHash}, ${input.display_name ?? null})
    ON CONFLICT (email) DO NOTHING
    RETURNING id, email
  `;
  if (!user) return reply.code(409).send({ error: "Email already registered" });
  return reply.code(201).send({ user, token: createJwt(user) });
});

app.post("/api/auth/login", async (request, reply) => {
  const input = loginSchema.parse(request.body);
  const [user] = await sql<{ id: string; email: string; password_hash: string }[]>`
    SELECT id, email, password_hash FROM users WHERE email = ${input.email.toLowerCase()} LIMIT 1
  `;
  if (!user || !(await verifyPassword(input.password, user.password_hash))) return reply.code(401).send({ error: "Invalid credentials" });
  return { user: { id: user.id, email: user.email }, token: createJwt({ id: user.id, email: user.email }) };
});

app.post("/api/auth/api-keys", async (request, reply) => {
  const user = await authenticate(request);
  const body = z.object({ name: z.string().min(1).max(100), expires_at: z.string().datetime().optional() }).parse(request.body);
  const key = toApiKey();
  const [created] = await sql<{ id: string; name: string; key_prefix: string; created_at: string }[]>`
    INSERT INTO api_keys (user_id, name, key_hash, key_prefix, expires_at)
    VALUES (${user.id}, ${body.name}, ${key.hash}, ${key.prefix}, ${body.expires_at ? new Date(body.expires_at) : null})
    RETURNING id, name, key_prefix, created_at
  `;
  return reply.code(201).send({ key: key.raw, ...created });
});

app.get("/api/auth/api-keys", async (request) => {
  const user = await authenticate(request);
  return sql`SELECT id, name, key_prefix, scopes, expires_at, revoked_at, last_used_at, created_at FROM api_keys WHERE user_id = ${user.id} ORDER BY created_at DESC`;
});

app.delete("/api/auth/api-keys/:id", async (request, reply) => {
  const user = await authenticate(request);
  const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
  const [key] = await sql<{ id: string }[]>`UPDATE api_keys SET revoked_at = NOW() WHERE id = ${id} AND user_id = ${user.id} AND revoked_at IS NULL RETURNING id`;
  if (!key) return reply.code(404).send({ error: "API key not found" });
  return { revoked: true };
});

app.get("/api/memories", async (request) => {
  const user = await authenticate(request);
  const query = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }).parse(request.query);
  return memoryRepository.list(user.id, query.limit);
});

app.post("/api/memories/search", async (request) => {
  const user = await authenticate(request);
  const input = z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(100).default(20) }).parse(request.body);
  return memoryRepository.search(user.id, input.query, input.limit);
});

app.post("/api/memories", async (request, reply) => {
  const user = await authenticate(request);
  const input = memorySchema.parse(request.body);
  let extracted: Awaited<ReturnType<typeof extractMemory>> = null;
  if (input.extract) extracted = await extractMemory(input.content);
  const memory = await sql.begin(async (tx) => {
    const [created] = await memoryRepository.create(user.id, {
      title: input.title ?? extracted?.title,
      content: input.content,
      category: input.category ?? extracted?.category,
      tags: input.tags ?? extracted?.tags,
      source: input.source,
      metadata: input.metadata,
    }, tx);
    await tx`INSERT INTO memory_history (memory_id, user_id, previous_content, content, source, metadata) VALUES (${created!.id}, ${user.id}, NULL, ${created!.content}, ${created!.source}, ${tx.json(created!.metadata as never)})`;
    return created!;
  });
  return reply.code(201).send({ memory, extracted });
});

app.get("/api/memories/:id", async (request, reply) => {
  const user = await authenticate(request);
  const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
  const [memory] = await memoryRepository.get(user.id, id);
  if (!memory) return reply.code(404).send({ error: "Memory not found" });
  return memory;
});

app.patch("/api/memories/:id", async (request, reply) => {
  const user = await authenticate(request);
  const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
  const input = memorySchema.partial().parse(request.body);
  const [memory] = await memoryRepository.update(user.id, id, input);
  if (!memory) return reply.code(404).send({ error: "Memory not found" });
  return memory;
});

app.delete("/api/memories/:id", async (request, reply) => {
  const user = await authenticate(request);
  const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
  const [memory] = await memoryRepository.remove(user.id, id);
  if (!memory) return reply.code(404).send({ error: "Memory not found" });
  return reply.code(204).send();
});

app.post("/api/memories/context", async (request) => {
  const user = await authenticate(request);
  const input = z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(20).default(8) }).parse(request.body);
  const memories = await memoryRepository.search(user.id, input.query, input.limit);
  return { query: input.query, context: memories.map((memory) => ({ id: memory.id, title: memory.title, content: memory.content, category: memory.category, tags: memory.tags, source: memory.source })), memory_count: memories.length };
});

const mcpTools = [
  { name: "search_memory", description: "Search the authenticated user's memories", endpoint: "/api/memories/search" },
  { name: "save_memory", description: "Save a new memory", endpoint: "/api/memories" },
  { name: "update_memory", description: "Update an existing memory", endpoint: "/api/memories/:id" },
  { name: "retrieve_context", description: "Retrieve compact relevant memory context", endpoint: "/api/memories/context" },
];

app.get("/mcp/tools", async () => ({ tools: mcpTools }));

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: "0.0.0.0" });
