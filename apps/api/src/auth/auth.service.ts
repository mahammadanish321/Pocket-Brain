import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import { sql } from "../db";
import { HttpError } from "../errors";

export type AuthUser = { id: string; email: string };

/** The authenticated caller. apiKeyId is set when the request used an API key rather than a login token. */
export type AuthContext = { userId: string; email: string; apiKeyId: string | null };

const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) throw new Error("JWT_SECRET must be set to a random string of at least 32 characters.");

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 12);
}

export async function verifyPassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}

export function createJwt(user: AuthUser) {
  return jwt.sign({ id: user.id, email: user.email }, jwtSecret!, { expiresIn: "7d", algorithm: "HS256" });
}

export async function authenticate(request: FastifyRequest): Promise<AuthContext> {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith("Bearer ")) throw new HttpError(401, "Unauthorized");
  const token = authorization.slice(7).trim();

  if (!token.startsWith("pb_")) {
    try {
      const payload = jwt.verify(token, jwtSecret!, { algorithms: ["HS256"] }) as Partial<AuthUser>;
      if (payload.id && payload.email) return { userId: payload.id, email: payload.email, apiKeyId: null };
    } catch {}
    throw new HttpError(401, "Unauthorized");
  }

  const hash = crypto.createHash("sha256").update(token).digest("hex");
  const [key] = await sql<{ id: string; user_id: string; email: string }[]>`
    UPDATE api_keys k SET last_used_at = NOW()
    FROM users u
    WHERE u.id = k.user_id
      AND k.key_hash = ${hash}
      AND k.revoked_at IS NULL
      AND (k.expires_at IS NULL OR k.expires_at > NOW())
    RETURNING k.id, k.user_id, u.email
  `;
  if (!key) throw new HttpError(401, "Unauthorized");
  return { userId: key.user_id, email: key.email, apiKeyId: key.id };
}

export function toApiKey() {
  const raw = `pb_${crypto.randomBytes(32).toString("base64url")}`;
  const hash = crypto.createHash("sha256").update(raw).digest("hex");
  return { raw, hash, prefix: raw.slice(0, 10) };
}
