import OpenAI from 'openai';
import { ProviderError, type ChatRequest, type Provider, type StreamEvent } from '../types.ts';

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
      for (const m of req.messages) {
        messages.push(m.images?.length && m.role === 'user'
          ? { role: 'user', content: [
              ...m.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mediaType};base64,${i.data}` } })),
              { type: 'text', text: m.content },
            ] }
          : { role: m.role, content: m.content });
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
          if (chunk.usage) yield { type: 'usage', input: chunk.usage.prompt_tokens ?? 0, output: chunk.usage.completion_tokens ?? 0 };
        }
      } catch (e) {
        if (e instanceof OpenAI.APIError) throw new ProviderError(e.message, e.status);
        throw e;
      }
    },
  };
}
