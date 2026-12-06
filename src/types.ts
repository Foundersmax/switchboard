// Provider-neutral shapes. Every conversation is stored in this form, so a
// thread can move between providers on any turn.

export type Tier = 'free' | 'pro' | 'max';
export type Skill = 'code' | 'reasoning' | 'writing' | 'analysis' | 'long' | 'quick' | 'creative' | 'research';

export interface Model {
  id: string;
  provider: string;
  label: string;
  tier: Tier;
  quality: number;   // 1-5
  speed: number;     // 1-5
  context: number;   // tokens
  vision: boolean;
  skills: Skill[];
  // USD per 1M tokens. Some providers charge more for the whole request once
  // the prompt passes a size threshold: that is `long`.
  // `cacheRead` / `cacheWrite`: rates for prompt tokens served from / written to the
  // provider's cache. Left out where unknown, those tokens bill at the full input rate.
  price: Rates & { long?: Rates & { over: number } };
  note?: string;
}

export interface Rates { in: number; out: number; cacheRead?: number; cacheWrite?: number }

export interface Image { mediaType: string; data: string } // base64

/** A document: plain text for every model, plus the PDF bytes where there is a PDF. */
export interface Attachment { name: string; mediaType: string; text: string; data?: string; pages?: number }

export interface Msg {
  role: 'user' | 'assistant';
  content: string;
  images?: Image[];
  files?: Attachment[];
}

export interface ChatRequest {
  model: Model;
  system?: string;
  messages: Msg[];
  maxTokens: number;
  signal?: AbortSignal;
}

export type StreamEvent =
  | { type: 'text'; text: string }
  | ({ type: 'usage' } & Usage);

/** Token counts for one request. `input` is the uncached part of the prompt only. */
export interface Usage { input: number; output: number; cacheRead?: number; cacheWrite?: number }

export interface Provider {
  id: string;
  stream(req: ChatRequest): AsyncIterable<StreamEvent>;
  /** Model IDs this API key can use, straight from the provider. */
  listModels?(): Promise<string[]>;
}

/** Errors worth retrying on another model: rate limits, overload, outages. */
export class ProviderError extends Error {
  status?: number;
  retryable: boolean;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
    this.retryable = status === undefined || status === 408 || status === 429 || status >= 500;
  }
}

/** A mistake the user can fix (bad input, wrong password): shown as-is, status 400. */
export class UserError extends Error {}
