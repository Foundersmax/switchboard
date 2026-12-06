import type { ChatRequest, Provider, StreamEvent } from '../types.ts';

const NAMES: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Gemini', xai: 'xAI', deepseek: 'DeepSeek', mistral: 'Mistral' };

// Stands in for any provider without an API key, so the whole product runs
// locally with zero setup. Replies are clearly labelled as demo output.
export function demoProvider(id: string): Provider {
  return {
    id,
    async *stream(req: ChatRequest): AsyncIterable<StreamEvent> {
      const lastMsg = req.messages.at(-1);
      const last = lastMsg?.content ?? '';
      const docs = (lastMsg?.files ?? []).map((f) => `${f.name}${f.pages ? ` (${f.pages} page${f.pages > 1 ? 's' : ''})` : ''}: "${f.text.replace(/\s+/g, ' ').slice(0, 60)}"`);
      const reply = `**Demo reply from ${req.model.label}.** Add your ${NAMES[id] ?? id} API key to get real answers.\n\n` +
        `You asked: "${last.slice(0, 140)}${last.length > 140 ? '…' : ''}"\n\n` +
        (docs.length ? `Attached: ${docs.join('; ')}\n\n` : '') +
        `This thread has ${req.messages.length} ${req.messages.length === 1 ? 'message' : 'messages'}. Switch models at any turn; the whole history goes with you.`;
      for (const word of reply.split(/(?<=\s)/)) {
        if (req.signal?.aborted) return;
        await new Promise((r) => setTimeout(r, 8));
        yield { type: 'text', text: word };
      }
      // Like a warm prompt cache: earlier turns are read from cache, the newest isn't.
      const tokens = (m: { content: string }) => Math.ceil(m.content.length / 4);
      const earlier = req.messages.slice(0, -1).reduce((n, m) => n + tokens(m), 0);
      yield { type: 'usage', input: tokens(req.messages.at(-1) ?? { content: '' }), output: Math.ceil(reply.length / 4), cacheRead: earlier };
    },
  };
}
