import Anthropic from '@anthropic-ai/sdk';
import { ProviderError, type ChatRequest, type Provider, type StreamEvent, type Usage } from '../types.ts';

/** Claude reports the uncached remainder, cache writes and cache reads separately. */
export const anthropicUsage = (u: any, output: number): Usage => ({
  input: u?.input_tokens ?? 0, output, cacheRead: u?.cache_read_input_tokens ?? 0, cacheWrite: u?.cache_creation_input_tokens ?? 0,
});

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
      // Automatic prompt caching: the breakpoint follows the end of the conversation,
      // so each turn reads everything before it from cache. History is append-only,
      // so the prefix stays byte-identical between turns.
      params.cache_control = { type: 'ephemeral' };
      // Fable is always-thinking (omit the param); others get adaptive thinking.
      if (!req.model.id.startsWith('claude-fable')) params.thinking = { type: 'adaptive' };
      if (req.model.id === 'claude-opus-5-5') params.output_config = { effort: 'medium' };
      if (FALLBACK_MODELS.has(req.model.id)) {
        params.betas = ['server-side-fallback-2026-07-01'];
        params.fallbacks = 'default';
      }
      try {
        const stream = client.beta.messages.stream(params as never, { signal: req.signal });
        let start: any, output = 0;
        for await (const ev of stream as AsyncIterable<any>) {
          if (ev.type === 'message_start') start = ev.message.usage;
          else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') yield { type: 'text', text: ev.delta.text };
          else if (ev.type === 'message_delta') {
            output = ev.usage?.output_tokens ?? output;
            if (ev.delta?.stop_reason === 'refusal') yield { type: 'text', text: '\n\n_The model declined this request._' };
          }
        }
        yield { type: 'usage', ...anthropicUsage(start, output) };
      } catch (e) {
        if (e instanceof Anthropic.APIError) throw new ProviderError(e.message, e.status);
        throw e;
      }
    },
  };
}
