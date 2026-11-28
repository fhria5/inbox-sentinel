// Phase 2 — Gemini adapter v2.
// Structured JSON only, schema-validated by the caller. Bounded: max 2
// attempts, 10s timeout each, output capped at 8192 chars, input capped
// upstream. No key -> { ok:false, error:'no_key' } so callers fall back
// deterministically instead of inventing a response.
// Uses globalThis.fetch so tests can stub it.
export interface GeminiCallResult {
  ok: boolean;
  data: unknown | null;
  source: 'gemini' | 'none';
  error?: string;
}

const MAX_OUTPUT_CHARS = 8192;

export async function callGeminiJSON(
  env: { GEMINI_API_KEY?: string; GEMINI_MODEL?: string },
  prompt: string,
  opts: { maxTokens?: number; timeoutMs?: number; retries?: number } = {},
): Promise<GeminiCallResult> {
  if (!env.GEMINI_API_KEY) return { ok: false, data: null, source: 'none', error: 'no_key' };
  const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const retries = opts.retries ?? 2;
  let lastError = 'unknown';
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await globalThis.fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { temperature: 0, maxOutputTokens: opts.maxTokens ?? 768 },
            }),
            signal: ctrl.signal,
          },
        );
        if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
        const data = await res.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
        const text = (data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '').slice(0, MAX_OUTPUT_CHARS);
        const cleaned = text.replace(/```json|```/g, '').trim();
        const start = cleaned.indexOf('{');
        const end = cleaned.lastIndexOf('}');
        if (start < 0 || end <= start) throw new Error('Gemini response contained no JSON object');
        return { ok: true, data: JSON.parse(cleaned.slice(start, end + 1)), source: 'gemini' };
      } finally { clearTimeout(timer); }
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      if (attempt + 1 < retries) await new Promise((r) => setTimeout(r, 500));
    }
  }
  return { ok: false, data: null, source: 'none', error: lastError };
}
