import { createAiProvider } from "./ai";
import { buildApp } from "./app";

const ai = createAiProvider();
const minSimilarity = Number(process.env.SEMANTIC_MIN_SIMILARITY);
const app = await buildApp({ ai, search: Number.isFinite(minSimilarity) && minSimilarity > 0 ? { minSimilarity } : {} });
if (!ai) app.log.warn("AI is disabled (no GEMINI_API_KEY or AI_PROVIDER=none): memories are saved without extraction or embeddings.");

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: "0.0.0.0" });
