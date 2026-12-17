import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate } from "../auth/auth.service";
import { categoryRepository } from "./category.repository";

const idParams = z.object({ id: z.uuid() });
const categoryInput = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(500).nullable().optional(),
});

export function registerCategoryRoutes(app: FastifyInstance) {
  app.get("/api/categories", async (request) => {
    const auth = await authenticate(request);
    return categoryRepository.list(auth.userId);
  });

  app.post("/api/categories", async (request, reply) => {
    const auth = await authenticate(request);
    return reply.code(201).send(await categoryRepository.create(auth.userId, categoryInput.parse(request.body)));
  });

  app.patch("/api/categories/:id", async (request, reply) => {
    const auth = await authenticate(request);
    const { id } = idParams.parse(request.params);
    const category = await categoryRepository.update(auth.userId, id, categoryInput.partial().parse(request.body));
    if (!category) return reply.code(404).send({ error: "Category not found" });
    return category;
  });

  /** The category's memories are kept and become uncategorised. */
  app.delete("/api/categories/:id", async (request, reply) => {
    const auth = await authenticate(request);
    const { id } = idParams.parse(request.params);
    if (!(await categoryRepository.remove(auth.userId, id))) return reply.code(404).send({ error: "Category not found" });
    return reply.code(204).send();
  });
}
