// Ollama's own API (POST /api/chat). It is used rather than Ollama's OpenAI-compatible one because
// only here can a request set the context's size: Ollama's default is 4,096 tokens on most machines,
// and a longer prompt would lose its beginning without a word.
import { ok, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import { replyTokens, type RunFailure } from '../limits.ts';
import type { AgentSettings } from '../settings.ts';
import { jsonOf, modelFailed, postForLines } from './lines.ts';
import type { ModelProvider, ModelReply } from './provider.ts';

const lineSchema = z.object({
  error: z.unknown().optional(),
  message: z.object({ content: z.string().default('') }).optional(),
  done: z.boolean().default(false),
  done_reason: z.string().optional(),
  prompt_eval_count: z.number().optional(),
  eval_count: z.number().optional(),
});

export function createOllama(
  settings: Pick<AgentSettings, 'url' | 'model' | 'apiKey' | 'contextTokens'>,
  silenceMs: number,
): ModelProvider {
  return {
    ask: (request, { signal, onText }) => {
      let text = '';
      const onLine = (line: string): Result<ModelReply, RunFailure> | undefined => {
        const parsed = lineSchema.safeParse(jsonOf(line));
        if (!parsed.success) {
          return modelFailed('The model server’s answer is not what Ollama sends.');
        }
        const {
          error,
          message,
          done,
          done_reason,
          prompt_eval_count = 0,
          eval_count,
        } = parsed.data;
        if (error !== undefined) {
          // Its text may name the model, so it stays with the model's server, which logs it.
          return modelFailed('The model server reported an error while the model was replying.');
        }
        text += message?.content ?? '';
        onText();
        if (!done) {
          return undefined;
        }
        // The agent's own count promised it less. A server too old to know `truncate` may have cut
        // the prompt to fill the context, so its reply is not to be trusted.
        if (prompt_eval_count > settings.contextTokens - replyTokens) {
          return modelFailed(
            'A question took more of the model’s context than was left for it. A larger MODEL_CONTEXT_TOKENS, if the model allows it, would help.',
          );
        }
        const tokens =
          eval_count === undefined
            ? {}
            : { tokens: { input: prompt_eval_count, output: eval_count } };
        return ok(
          done_reason === 'length'
            ? { kind: 'cut-off', ...tokens }
            : { kind: 'whole', text, ...tokens },
        );
      };
      return postForLines(
        {
          url: `${settings.url}/api/chat`,
          headers:
            settings.apiKey === undefined ? {} : { authorization: `Bearer ${settings.apiKey}` },
          body: {
            model: settings.model,
            messages: request.messages,
            format: request.schema,
            stream: true,
            // Thinking would use up the reply's room.
            think: false,
            // An error, instead of a prompt with its beginning cut off.
            truncate: false,
            options: { temperature: 0, num_ctx: settings.contextTokens, num_predict: replyTokens },
          },
          ...{ silenceMs, signal },
        },
        onLine,
      );
    },
  };
}
