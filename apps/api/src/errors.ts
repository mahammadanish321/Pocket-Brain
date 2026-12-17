import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";

export class HttpError extends Error {
  constructor(readonly statusCode: number, message: string, readonly details?: unknown) {
    super(message);
    this.name = "HttpError";
  }
}

export function errorHandler(error: FastifyError | Error, request: FastifyRequest, reply: FastifyReply) {
  if (error instanceof HttpError) {
    return reply.code(error.statusCode).send({ error: error.message, ...(error.details ? { details: error.details } : {}) });
  }
  if (error instanceof ZodError) return reply.code(400).send({ error: "Invalid request", details: error.issues });
  const fastifyError = error as FastifyError;
  if (fastifyError.validation) return reply.code(400).send({ error: "Invalid request", details: fastifyError.validation });
  if (fastifyError.statusCode && fastifyError.statusCode < 500) return reply.code(fastifyError.statusCode).send({ error: error.message });
  request.log.error(error);
  return reply.code(500).send({ error: "Internal server error" });
}
