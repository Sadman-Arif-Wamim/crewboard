import { describe, expect, it } from 'vitest';
import { parseSettings } from './settings.ts';

const valid = {
  MODEL_PROVIDER: 'ollama',
  MODEL_URL: 'http://ollama:11434',
  MODEL_NAME: 'example-model:7b',
};
/** Stands for something typed in the wrong place: no message may repeat it. */
const misplaced = 'example-client-secret';

describe('parseSettings', () => {
  it('reads the model’s server, name and context, with a default for the last', () => {
    expect(parseSettings(valid)).toEqual({
      ok: true,
      value: {
        ...{ provider: 'ollama', url: 'http://ollama:11434', model: 'example-model:7b' },
        ...{ apiKey: undefined, contextTokens: 16_384 },
      },
    });
  });

  it('reads a key, a larger context and an address with a path', () => {
    const env = {
      ...{ MODEL_PROVIDER: 'openai', MODEL_URL: 'https://api.example.com/v1/' },
      ...{ MODEL_NAME: 'example', MODEL_API_KEY: misplaced, MODEL_CONTEXT_TOKENS: '32768' },
    };
    expect(parseSettings(env)).toMatchObject({
      value: { url: 'https://api.example.com/v1', apiKey: misplaced, contextTokens: 32_768 },
    });
    expect(parseSettings({ ...env, MODEL_API_KEY: '' })).toMatchObject({
      value: { apiKey: undefined },
    });
  });

  it.each([
    ['MODEL_PROVIDER', misplaced],
    ['MODEL_PROVIDER', undefined],
    ['MODEL_URL', misplaced],
    ['MODEL_URL', `ftp://${misplaced}`],
    ['MODEL_URL', `http://me:${misplaced}@example.com`],
    ['MODEL_URL', `http://example.com/?key=${misplaced}`],
    ['MODEL_NAME', `${misplaced} two`],
    ['MODEL_NAME', ''],
    ['MODEL_API_KEY', `${misplaced}\n`],
    ['MODEL_CONTEXT_TOKENS', misplaced],
    ['MODEL_CONTEXT_TOKENS', '4096'],
  ])('refuses a wrong %s, naming it and never its value', (name, value) => {
    const parsed = parseSettings({ ...valid, [name]: value });
    const message = parsed.ok ? '' : parsed.error.message;
    expect(message).toMatch(new RegExp(`^${name} must `));
    expect(message).not.toContain(misplaced);
  });
});
