// How the agent talks to a model, whatever serves it. A question is a list of messages and the JSON
// schema its reply must follow; servers that can hold a model to the schema do, and the reply is
// checked again either way (ask.ts).
import type { Result } from '@crewboard/kernel';
import type { RunFailure } from '../limits.ts';

export interface ModelMessage {
  readonly role: 'system' | 'user';
  readonly content: string;
}

export interface ModelRequest {
  readonly messages: readonly ModelMessage[];
  /** Names the schema, for servers that want a name. Letters and underscores. */
  readonly name: string;
  readonly schema: Readonly<Record<string, unknown>>;
}

/** The tokens one reply took, as the model's server counted them. */
export interface ReplyTokens {
  readonly input: number;
  readonly output: number;
}

/** `tokens` is absent when the server does not say. */
export type ModelReply = { readonly tokens?: ReplyTokens } & (
  | { readonly kind: 'whole'; readonly text: string }
  /** The model reached the most it may write for one reply. */
  | { readonly kind: 'cut-off' }
);

/** A provider that also adds up what its replies took. */
export function withTokenCount(model: ModelProvider): {
  readonly model: ModelProvider;
  /** Undefined until a reply says what it took. */
  readonly spent: () => ReplyTokens | undefined;
} {
  let spent: ReplyTokens | undefined;
  return {
    model: {
      ask: async (request, options) => {
        const reply = await model.ask(request, options);
        if (reply.ok && reply.value.tokens !== undefined) {
          const { input, output } = reply.value.tokens;
          spent = { input: (spent?.input ?? 0) + input, output: (spent?.output ?? 0) + output };
        }
        return reply;
      },
    },
    spent: () => spent,
  };
}

export interface ModelProvider {
  /**
   * Asks once. `onText` is called as the reply arrives. Rejects only when `signal` aborts; what goes
   * wrong with the server is a failure whose message names no address, model or key.
   */
  ask(
    request: ModelRequest,
    options: { readonly signal: AbortSignal; readonly onText: () => void },
  ): Promise<Result<ModelReply, RunFailure>>;
}
