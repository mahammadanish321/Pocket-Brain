// Integration-test setup. Import this before anything from ../src.
// Each test run creates its own new database next to TEST_DATABASE_URL and points the app at it,
// so tests never modify or delete existing data. Use a disposable server (see README) since run databases are left behind.
import postgres from "postgres";
import {
  AiProviderError, EMBEDDING_DIMENSIONS, extractionSchema, normalizeVector,
  type AiProvider, type Extraction, type ExtractionContext,
} from "../src/ai/types";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
export const hasTestDatabase = Boolean(testDatabaseUrl);

if (testDatabaseUrl && !process.env.POCKET_BRAIN_TEST_RUN_DB) {
  const base = new URL(testDatabaseUrl);
  const baseName = base.pathname.slice(1);
  if (!baseName.endsWith("_test")) throw new Error(`TEST_DATABASE_URL must name a database ending in _test, got "${baseName}"`);
  const runName = `${baseName}_run_${Date.now().toString(36)}_${process.pid}`;
  const admin = postgres(testDatabaseUrl, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE "${runName}"`);
  await admin.end();
  base.pathname = `/${runName}`;
  process.env.POCKET_BRAIN_TEST_RUN_DB = runName;
  process.env.DATABASE_URL = base.toString();
  process.env.JWT_SECRET = "integration-test-secret-at-least-32-characters";
}

/** Bag-of-words vector: texts sharing words are similar, identical word sets are identical. */
export function fakeEmbedding(text: string) {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    let hash = 2166136261;
    for (const char of word) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619) >>> 0;
    vector[hash % EMBEDDING_DIMENSIONS]! += 1;
  }
  return normalizeVector(vector);
}

const emptyExtraction = { title: null, summary: null, category: null, tags: [], occurred_at: null, entities: [], relationships: [] };

/** Deterministic AI: extractions are scripted per test by a phrase the memory text contains. */
export class FakeAi implements AiProvider {
  readonly name = "fake";
  readonly embeddingModel = "fake-embedding";
  scripted = new Map<string, Partial<Extraction>>();
  failExtract = false;
  failEmbed = false;
  extractCalls: Array<{ text: string; context: ExtractionContext }> = [];

  script(phrase: string, extraction: Partial<Extraction>) {
    this.scripted.set(phrase, extraction);
  }

  async extract(text: string, context: ExtractionContext) {
    this.extractCalls.push({ text, context });
    if (this.failExtract) throw new AiProviderError("fake extraction outage");
    const match = [...this.scripted].find(([phrase]) => text.includes(phrase));
    return extractionSchema.parse({ ...emptyExtraction, ...match?.[1] });
  }

  async embed(texts: string[]) {
    if (this.failEmbed) throw new AiProviderError("fake embedding outage");
    return texts.map(fakeEmbedding);
  }
}

/** Bag-of-words vectors are less similar than real embeddings, so tests use a lower semantic cut-off. */
export async function startApp(ai: AiProvider | null, search = { minSimilarity: 0.3 }) {
  const { sql } = await import("../src/db");
  const { migrate } = await import("../src/migrate");
  const { buildApp } = await import("../src/app");
  await migrate(sql, () => {});
  const app = await buildApp({ ai, logger: false, search });
  await app.ready();
  return { app, sql };
}

type App = Awaited<ReturnType<typeof startApp>>["app"];

/** Registers a user and returns request helpers authenticated with a fresh API key. */
export async function createUser(app: App, email: string) {
  const registered = await app.inject({ method: "POST", url: "/api/auth/register", payload: { email, password: "correct-horse-battery" } });
  const { token } = registered.json() as { token: string };
  const keyResponse = await app.inject({
    method: "POST", url: "/api/auth/api-keys", headers: { authorization: `Bearer ${token}` }, payload: { name: "tests" },
  });
  const { key, id: apiKeyId } = keyResponse.json() as { key: string; id: string };
  const headers = { authorization: `Bearer ${key}` };
  const request = async (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object) => {
    const response = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
    return { status: response.statusCode, body: response.body ? response.json() : null };
  };
  return { apiKeyId, request };
}
