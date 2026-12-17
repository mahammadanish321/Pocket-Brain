export async function extractMemory(text: string) {
  const apiKey = process.env.GEMINI_API_KEY;
  const model = process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite";
  if (!apiKey) return null;

  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({
      contents: [{ parts: [{ text: `Extract structured personal memory from this text. Return only JSON with keys title, content, category, tags. Text: ${text}` }] }],
      generationConfig: { responseMimeType: "application/json", maxOutputTokens: 300 },
    }),
  });
  if (!response.ok) return null;
  const data = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
  const raw = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!raw) return null;
  try { return JSON.parse(raw) as { title?: string; content?: string; category?: string; tags?: string[] }; } catch { return null; }
}
