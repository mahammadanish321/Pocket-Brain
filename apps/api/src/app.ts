import Fastify, { type FastifyServerOptions } from "fastify";
import cors from "@fastify/cors";
import type { AiProvider } from "./ai";
import { registerAuthRoutes } from "./auth/auth.routes";
import { registerCategoryRoutes } from "./categories/category.routes";
import { sql } from "./db";
import { registerEntityRoutes } from "./entities/entity.routes";
import { errorHandler } from "./errors";
import { registerMcpRoutes } from "./mcp/mcp.server";
import { registerMemoryRoutes } from "./memories/memory.routes";
import { createMemoryService } from "./memories/memory.service";
import { registerRelationshipRoutes } from "./relationships/relationship.routes";
import { registerSearchRoutes } from "./search/search.routes";
import { createSearchService, DEFAULT_SEARCH_CONFIG, type SearchConfig } from "./search/search.service";

export async function buildApp(options: { ai: AiProvider | null; logger?: FastifyServerOptions["logger"]; search?: Partial<SearchConfig> }) {
  const app = Fastify({ logger: options.logger ?? true });
  await app.register(cors, { origin: true });
  app.setErrorHandler(errorHandler);

  app.get("/health", async (_request, reply) => {
    try {
      await sql`SELECT 1`;
      return { status: "ok", service: "pocket-brain-api", database: "connected", ai: options.ai?.name ?? "disabled" };
    } catch {
      return reply.code(503).send({ status: "degraded", service: "pocket-brain-api", database: "unreachable" });
    }
  });

  const memories = createMemoryService(options.ai, app.log);
  registerAuthRoutes(app);
  registerMemoryRoutes(app, memories);
  registerSearchRoutes(app, createSearchService(options.ai, { ...DEFAULT_SEARCH_CONFIG, ...options.search }));
  registerCategoryRoutes(app);
  registerEntityRoutes(app);
  registerRelationshipRoutes(app);
  registerMcpRoutes(app);
  return app;
}
