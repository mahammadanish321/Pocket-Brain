import type { FastifyInstance } from "fastify";

// Tool discovery for MCP-style clients. A real MCP transport (@modelcontextprotocol/sdk) is Phase 5.
export const mcpTools = [
  { name: "search_memory", description: "Hybrid keyword, semantic, entity and relationship search over the user's memories", method: "POST", endpoint: "/api/memories/search" },
  { name: "save_memory", description: "Save a new memory; entities, relationships and a category are extracted automatically", method: "POST", endpoint: "/api/memories" },
  { name: "update_memory", description: "Update an existing memory (history is kept)", method: "PATCH", endpoint: "/api/memories/:id" },
  { name: "retrieve_context", description: "Relevant memories, entities and connections as a compact, prompt-ready bundle", method: "POST", endpoint: "/api/memories/context" },
  { name: "search_entities", description: "Find people, places, organizations, events and projects", method: "GET", endpoint: "/api/entities?q=" },
  { name: "get_entity", description: "Get an entity (e.g. a person) with its relationships and memories", method: "GET", endpoint: "/api/entities/:id" },
  { name: "get_relationships", description: "Explore connections between entities", method: "GET", endpoint: "/api/relationships?entity_id=" },
  { name: "explore_graph", description: "An entity's neighbourhood in the knowledge graph, up to 3 hops", method: "GET", endpoint: "/api/entities/:id/graph?depth=" },
];

export function registerMcpRoutes(app: FastifyInstance) {
  app.get("/mcp/tools", async () => ({ tools: mcpTools }));
}
