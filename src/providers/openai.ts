import OpenAI from 'openai';
import { ProviderError, type ChatRequest, type Provider, type StreamEvent, type Usage } from '../types.ts';

/** prompt_tokens includes cached tokens. OpenAI and xAI report them in
 *  prompt_tokens_details.cached_tokens; DeepSeek as prompt_cache_hit_tokens. */
export function openaiUsage(u: any): Usage {
  const prompt = u?.prompt_tokens ?? 0;
  const cached = Math.min(prompt, u?.prompt_tokens_details?.cached_tokens ?? u?.prompt_cache_hit_tokens ?? 0);
  return { input: prompt - cached, output: u?.completion_tokens ?? 0, cacheRead: cached };
}
import { asText } from '../documents.ts';

// OpenAI's Chat Completions shape. xAI (Grok), DeepSeek and Mistral serve the
// same API, so one adapter covers all of them with a different base URL.
export function openaiCompatibleProvider(id: string, apiKey: string, baseURL?: string): Provider {
  const client = new OpenAI({ apiKey, baseURL });
  return {
    id,
    async listModels() {
      const ids: string[] = [];
      for await (const m of client.models.list()) ids.push(m.id);
      return ids;
    },
    async *stream(req: ChatRequest): AsyncIterable<StreamEvent> {
      const messages: any[] = [];
      if (req.system) messages.push({ role: 'system', content: req.system });
      // OpenAI takes PDFs as files; the compatible providers get each document's text.
      const nativePdf = id === 'openai';
      for (const m of req.messages) {
        const files = m.files ?? [];
        const pdfParts = nativePdf ? files.filter((f) => f.data) : [];
        const textDocs = files.filter((f) => !pdfParts.includes(f)).map(asText);
        const text = [...textDocs, m.content].filter(Boolean).join('\n\n');
        const rich = m.role === 'user' && (m.images?.length || pdfParts.length);
        messages.push(rich
          ? { role: 'user', content: [
              ...pdfParts.map((f) => ({ type: 'file', file: { filename: f.name, file_data: `data:application/pdf;base64,${f.data}` } })),
              ...(m.images ?? []).map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mediaType};base64,${i.data}` } })),
              { type: 'text', text },
            ] }
          : { role: m.role, content: text });
      }
      try {
        const stream = await client.chat.completions.create({
          model: req.model.id,
          messages,
          stream: true,
          stream_options: { include_usage: true },
          // OpenAI renamed this; the compatible providers still read max_tokens.
          ...(id === 'openai' ? { max_completion_tokens: req.maxTokens } : { max_tokens: req.maxTokens }),
        }, { signal: req.signal });
        for await (const chunk of stream) {
          const text = chunk.choices?.[0]?.delta?.content;
          if (text) yield { type: 'text', text };
          if (chunk.usage) yield { type: 'usage', ...openaiUsage(chunk.usage) };
        }
      } catch (e) {
        if (e instanceof OpenAI.APIError) throw new ProviderError(e.message, e.status);
        throw e;
      }
    },
  };
}
