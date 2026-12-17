import { GeminiProvider } from "./gemini";
import type { AiProvider } from "./types";

export * from "./types";

/** Returns the configured provider, or null when AI is switched off or has no key (memories are still saved, unprocessed). */
export function createAiProvider(env: Record<string, string | undefined> = process.env): AiProvider | null {
  const provider = env.AI_PROVIDER ?? "gemini";
  if (provider === "none") return null;
  if (provider !== "gemini") throw new Error(`Unsupported AI_PROVIDER "${provider}". Use "gemini" or "none".`);
  if (!env.GEMINI_API_KEY) return null;
  return new GeminiProvider(
    env.GEMINI_API_KEY,
    env.GEMINI_MODEL ?? "gemini-3.5-flash-lite",
    env.GEMINI_EMBEDDING_MODEL ?? "gemini-embedding-2",
  );
}
