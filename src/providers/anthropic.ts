import Anthropic from '@anthropic-ai/sdk';
import { ProviderError, type ChatRequest, type Provider, type StreamEvent } from '../types.ts';

// Models that support server-side refusal fallback ("default" routes by category).
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2']);

export function anthropicProvider(apiKey: string): Provider {
  const client = new Anthropic({ apiKey });
  return {
    id: 'anthropic',
    async listModels() {
      const ids: string[] = [];
      for await (const m of client.models.list()) ids.push(m.id);
      return ids;
    },
    async *stream(req: ChatRequest): AsyncIterable<StreamEvent> {
      const params: Record<string, unknown> = {
        model: req.model.id,
        max_tokens: req.maxTokens,
        messages: req.messages.map((m) => ({
          role: m.role,
          content: [
            // Claude reads PDFs natively (text and page images); text files go in as text documents.
            ...(m.files ?? []).map((f) => f.data
              ? { type: 'document', title: f.name, source: { type: 'base64', media_type: 'application/pdf', data: f.data } }
              : { type: 'document', title: f.name, source: { type: 'text', media_type: 'text/plain', data: f.text || ' ' } }),
            ...(m.images ?? []).map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } })),
            { type: 'text', text: m.content || ' ' },
          ],
        })),
      };
      if (req.system) params.system = req.system;
      // Fable is always-thinking (omit the param); others get adaptive thinking.
      if (!req.model.id.startsWith('claude-fable')) params.thinking = { type: 'adaptive' };
      if (req.model.id === 'claude-opus-5-5') params.output_config = { effort: 'medium' };
      if (FALLBACK_MODELS.has(req.model.id)) {
        params.betas = ['server-side-fallback-2026-07-01'];
        params.fallbacks = 'default';
      }
      try {
        const stream = client.beta.messages.stream(params as never, { signal: req.signal });
        let input = 0, output = 0;
        for await (const ev of stream as AsyncIterable<any>) {
          if (ev.type === 'message_start') input = ev.message.usage?.input_tokens ?? 0;
          else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') yield { type: 'text', text: ev.delta.text };
          else if (ev.type === 'message_delta') {
            output = ev.usage?.output_tokens ?? output;
            if (ev.delta?.stop_reason === 'refusal') yield { type: 'text', text: '\n\n_The model declined this request._' };
          }
        }
        yield { type: 'usage', input, output };
      } catch (e) {
        if (e instanceof Anthropic.APIError) throw new ProviderError(e.message, e.status);
        throw e;
      }
    },
  };
}
