// The API many servers share with OpenAI's (POST <address>/chat/completions), with the reply sent
// as server-sent events. The size of the model's context is the server's own setting here, so
// MODEL_CONTEXT_TOKENS must not be more than that.
import { ok, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import { replyTokens, type RunFailure } from '../limits.ts';
import type { AgentSettings } from '../settings.ts';
import { jsonOf, modelFailed, postForLines } from './lines.ts';
import type { ModelProvider, ModelReply } from './provider.ts';

const eventSchema = z.object({
  error: z.unknown().optional(),
  choices: z
    .array(
      z.object({
        delta: z.object({ content: z.string().nullish() }).optional(),
        finish_reason: z.string().nullish(),
      }),
    )
    .default([]),
});

export function createOpenAiCompatible(
  settings: Pick<AgentSettings, 'url' | 'model' | 'apiKey'>,
  silenceMs: number,
): ModelProvider {
  return {
    ask: (request, { signal, onText }) => {
      let text = '';
      let reason: string | undefined;
      const finished = (): Result<ModelReply, RunFailure> | undefined => {
        switch (reason) {
          case undefined:
            return undefined;
          case 'stop':
            return ok({ kind: 'whole', text });
          case 'length':
            return ok({ kind: 'cut-off' });
          default:
            return modelFailed('The model server ended the reply for a reason of its own.');
        }
      };
      const onLine = (line: string): Result<ModelReply, RunFailure> | undefined => {
        // Other fields of an event, and comments that keep the connection open.
        const data = /^data:(.*)$/.exec(line.trimEnd())?.[1]?.trim();
        if (data === undefined) {
          return undefined;
        }
        if (data === '[DONE]') {
          return finished() ?? modelFailed('The model server ended the reply without a reason.');
        }
        const parsed = eventSchema.safeParse(jsonOf(data));
        if (!parsed.success) {
          return modelFailed('The model server’s answer is not what an OpenAI-compatible one is.');
        }
        if (parsed.data.error !== undefined && parsed.data.error !== null) {
          return modelFailed('The model server reported an error while the model was replying.');
        }
        const [choice] = parsed.data.choices;
        text += choice?.delta?.content ?? '';
        reason ??= choice?.finish_reason ?? undefined;
        onText();
        return finished();
      };
      return postForLines(
        {
          url: `${settings.url}/chat/completions`,
          headers:
            settings.apiKey === undefined ? {} : { authorization: `Bearer ${settings.apiKey}` },
          body: {
            model: settings.model,
            messages: request.messages,
            response_format: {
              type: 'json_schema',
              json_schema: { name: request.name, strict: true, schema: request.schema },
            },
            ...{ stream: true, temperature: 0, max_tokens: replyTokens },
          },
          ...{ silenceMs, signal },
        },
        onLine,
      );
    },
  };
}
