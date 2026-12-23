// The agent's settings, from its environment. The operator sets them for the engine in the runner's
// file (ADR 0047), so their names have no CREWBOARD_ prefix: an engine never gets those. A key comes
// from the runner's secrets file. The runner does not redact the plain ones, so nothing the agent
// says, its errors and its error output included, ever holds a setting's value.
import { err, ok, type Result } from '@crewboard/kernel';
import { z } from 'zod';

export const modelProviders = ['ollama', 'openai'] as const;

export interface AgentSettings {
  /** Which of the two APIs the model's server speaks. */
  readonly provider: (typeof modelProviders)[number];
  /** Where the API starts, with no slash at the end. */
  readonly url: string;
  readonly model: string;
  readonly apiKey: string | undefined;
  /** How much the model reads and writes for one question, in tokens. */
  readonly contextTokens: number;
}

const settingsSchema = z.object({
  MODEL_PROVIDER: z.enum(modelProviders),
  MODEL_URL: z.string().refine((text) => {
    const url = URL.canParse(text) ? new URL(text) : undefined;
    return (
      url !== undefined &&
      ['http:', 'https:'].includes(url.protocol) &&
      ![url.username, url.password, url.search, url.hash].some((part) => part !== '')
    );
  }),
  MODEL_NAME: z.string().regex(/^[\x21-\x7e]{1,200}$/),
  MODEL_API_KEY: z
    .string()
    .regex(/^[\x21-\x7e]*$/)
    .optional(),
  MODEL_CONTEXT_TOKENS: z
    .string()
    .regex(/^\d{4,7}$/)
    .default('16384')
    .transform(Number)
    .refine((tokens) => tokens >= 8_192 && tokens <= 1_048_576),
});

const expected: Readonly<Record<string, string>> = {
  MODEL_PROVIDER: `must be one of: ${modelProviders.join(', ')}`,
  MODEL_URL:
    'must be an http or https address, without a user name, a password, a query or a fragment',
  MODEL_NAME: 'must be the name of a model, without spaces',
  MODEL_API_KEY: 'must have no spaces or line breaks',
  MODEL_CONTEXT_TOKENS: 'must be a whole number from 8192 to 1048576',
};

export interface InvalidSettings {
  readonly code: 'InvalidSettings';
  /** Names the variables that are wrong, and never what they hold. */
  readonly message: string;
}

export function parseSettings(
  env: Readonly<Record<string, string | undefined>>,
): Result<AgentSettings, InvalidSettings> {
  const parsed = settingsSchema.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
    const message = names.map((name) => `${name} ${expected[name] ?? 'is invalid'}.`).join(' ');
    return err({ code: 'InvalidSettings', message });
  }
  const { MODEL_PROVIDER, MODEL_URL, MODEL_NAME, MODEL_API_KEY, MODEL_CONTEXT_TOKENS } =
    parsed.data;
  return ok({
    provider: MODEL_PROVIDER,
    url: MODEL_URL.replace(/\/+$/, ''),
    model: MODEL_NAME,
    apiKey: MODEL_API_KEY === '' ? undefined : MODEL_API_KEY,
    contextTokens: MODEL_CONTEXT_TOKENS,
  });
}
