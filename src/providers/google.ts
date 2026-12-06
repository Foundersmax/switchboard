import { GoogleGenAI, ApiError } from '@google/genai';
import { ProviderError, type ChatRequest, type Provider, type StreamEvent, type Usage } from '../types.ts';

/** promptTokenCount includes implicitly cached tokens (cachedContentTokenCount). */
export function geminiUsage(m: any): Usage {
  const prompt = m?.promptTokenCount ?? 0;
  const cached = Math.min(prompt, m?.cachedContentTokenCount ?? 0);
  return { input: prompt - cached, output: (m?.candidatesTokenCount ?? 0) + (m?.thoughtsTokenCount ?? 0), cacheRead: cached };
}
import { asText } from '../documents.ts';

export function googleProvider(apiKey: string): Provider {
  const ai = new GoogleGenAI({ apiKey });
  return {
    id: 'google',
    async listModels() {
      const ids: string[] = [];
      for await (const m of await ai.models.list()) if (m.name) ids.push(m.name.replace(/^models\//, ''));
      return ids;
    },
    async *stream(req: ChatRequest): AsyncIterable<StreamEvent> {
      const contents = req.messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [
          // Gemini reads PDFs natively; text files go in as text.
          ...(m.files ?? []).map((f) => (f.data ? { inlineData: { mimeType: 'application/pdf', data: f.data } } : { text: asText(f) })),
          ...(m.images ?? []).map((i) => ({ inlineData: { mimeType: i.mediaType, data: i.data } })),
          { text: m.content },
        ],
      }));
      try {
        const stream = await ai.models.generateContentStream({
          model: req.model.id,
          contents,
          config: { systemInstruction: req.system, maxOutputTokens: req.maxTokens, abortSignal: req.signal },
        });
        let meta: any;
        for await (const chunk of stream) {
          if (chunk.text) yield { type: 'text', text: chunk.text };
          if (chunk.usageMetadata) meta = chunk.usageMetadata;
        }
        yield { type: 'usage', ...geminiUsage(meta) };
      } catch (e) {
        if (e instanceof ApiError) throw new ProviderError(e.message, e.status);
        throw e;
      }
    },
  };
}
