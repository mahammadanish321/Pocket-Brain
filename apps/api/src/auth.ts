import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import { sql } from "./db";

export type AuthUser = { id: string; email: string };

const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) throw new Error("JWT_SECRET must be set to a random string of at least 32 characters.");

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 12);
}

export async function verifyPassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}

export function createJwt(user: AuthUser) {
  return jwt.sign({ id: user.id, email: user.email }, jwtSecret!, { expiresIn: "7d" });
}

export async function authenticate(request: FastifyRequest): Promise<AuthUser> {
  const authorization = request.headers.authorization;
  if (!authorization) throw new Error("UNAUTHORIZED");

  if (authorization.startsWith("Bearer ")) {
    const token = authorization.slice(7);
    try {
      const payload = jwt.verify(token, jwtSecret!) as Partial<AuthUser>;
      if (payload.id && payload.email) return { id: payload.id, email: payload.email };
    } catch {}

    const hash = crypto.createHash("sha256").update(token).digest("hex");
    const [key] = await sql<{ user_id: string; email: string }[]>`
      SELECT k.user_id, u.email
      FROM api_keys k
      JOIN users u ON u.id = k.user_id
      WHERE k.key_hash = ${hash}
        AND k.revoked_at IS NULL
        AND (k.expires_at IS NULL OR k.expires_at > NOW())
      LIMIT 1
    `;
    if (key) {
      await sql`UPDATE api_keys SET last_used_at = NOW() WHERE key_hash = ${hash}`;
      return { id: key.user_id, email: key.email };
    }
  }

  throw new Error("UNAUTHORIZED");
}

export function toApiKey() {
  const raw = `pb_${crypto.randomBytes(32).toString("base64url")}`;
  const hash = crypto.createHash("sha256").update(raw).digest("hex");
  return { raw, hash, prefix: raw.slice(0, 10) };
}
