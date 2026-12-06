import { GoogleGenAI, ApiError } from '@google/genai';
import { ProviderError, type ChatRequest, type Provider, type StreamEvent } from '../types.ts';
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
        let input = 0, output = 0;
        for await (const chunk of stream) {
          if (chunk.text) yield { type: 'text', text: chunk.text };
          if (chunk.usageMetadata) {
            input = chunk.usageMetadata.promptTokenCount ?? input;
            output = chunk.usageMetadata.candidatesTokenCount ?? output;
          }
        }
        yield { type: 'usage', input, output };
      } catch (e) {
        if (e instanceof ApiError) throw new ProviderError(e.message, e.status);
        throw e;
      }
    },
  };
}
