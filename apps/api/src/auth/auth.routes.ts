import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sql } from "../db";
import { authenticate, createJwt, hashPassword, toApiKey, verifyPassword } from "./auth.service";

const registerSchema = z.object({
  email: z.email().max(254),
  password: z.string().min(8).max(200),
  display_name: z.string().trim().min(1).max(100).optional(),
});
const loginSchema = z.object({ email: z.email(), password: z.string().min(1).max(200) });
const apiKeySchema = z.object({ name: z.string().trim().min(1).max(100), expires_at: z.iso.datetime({ offset: true }).optional() });

export function registerAuthRoutes(app: FastifyInstance) {
  app.post("/api/auth/register", async (request, reply) => {
    const input = registerSchema.parse(request.body);
    const email = input.email.toLowerCase();
    const [existing] = await sql<{ id: string }[]>`SELECT id FROM users WHERE email = ${email} LIMIT 1`;
    if (existing) return reply.code(409).send({ error: "Email already registered" });
    const passwordHash = await hashPassword(input.password);
    const [user] = await sql<{ id: string; email: string }[]>`
      INSERT INTO users (email, password_hash, display_name)
      VALUES (${email}, ${passwordHash}, ${input.display_name ?? null})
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
    const auth = await authenticate(request);
    const body = apiKeySchema.parse(request.body);
    const key = toApiKey();
    const [created] = await sql<{ id: string; name: string; key_prefix: string; created_at: Date }[]>`
      INSERT INTO api_keys (user_id, name, key_hash, key_prefix, expires_at)
      VALUES (${auth.userId}, ${body.name}, ${key.hash}, ${key.prefix}, ${body.expires_at ? new Date(body.expires_at) : null})
      RETURNING id, name, key_prefix, created_at
    `;
    return reply.code(201).send({ key: key.raw, ...created });
  });

  app.get("/api/auth/api-keys", async (request) => {
    const auth = await authenticate(request);
    return sql`
      SELECT id, name, key_prefix, scopes, expires_at, revoked_at, last_used_at, created_at
      FROM api_keys WHERE user_id = ${auth.userId} ORDER BY created_at DESC
    `;
  });

  app.delete("/api/auth/api-keys/:id", async (request, reply) => {
    const auth = await authenticate(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const [key] = await sql<{ id: string }[]>`
      UPDATE api_keys SET revoked_at = NOW() WHERE id = ${id} AND user_id = ${auth.userId} AND revoked_at IS NULL RETURNING id
    `;
    if (!key) return reply.code(404).send({ error: "API key not found" });
    return { revoked: true };
  });
}
