import type { ChatRequest, Provider, StreamEvent } from '../types.ts';

const NAMES: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Gemini', xai: 'xAI', deepseek: 'DeepSeek', mistral: 'Mistral' };

// Stands in for any provider without an API key, so the whole product runs
// locally with zero setup. Replies are clearly labelled as demo output.
export function demoProvider(id: string): Provider {
  return {
    id,
    async *stream(req: ChatRequest): AsyncIterable<StreamEvent> {
      const last = req.messages.at(-1)?.content ?? '';
      const reply = `**Demo reply from ${req.model.label}.** Add your ${NAMES[id] ?? id} API key to get real answers.\n\n` +
        `You asked: "${last.slice(0, 140)}${last.length > 140 ? '…' : ''}"\n\n` +
        `This thread has ${req.messages.length} ${req.messages.length === 1 ? 'message' : 'messages'}. Switch models at any turn; the whole history goes with you.`;
      for (const word of reply.split(/(?<=\s)/)) {
        if (req.signal?.aborted) return;
        await new Promise((r) => setTimeout(r, 8));
        yield { type: 'text', text: word };
      }
      const chars = req.messages.reduce((n, m) => n + m.content.length, 0);
      yield { type: 'usage', input: Math.ceil(chars / 4), output: Math.ceil(reply.length / 4) };
    },
  };
}
