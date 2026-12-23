import { describe, expect, it } from 'vitest';
import { builtInScripts } from './built-in-scripts.ts';
import { parseScriptCatalogue, parseSessionScript } from './script.ts';

/** The message of a refused script, or undefined for an accepted one. */
function refusal(result: ReturnType<typeof parseSessionScript>): string | undefined {
  return result.ok ? undefined : result.error.message;
}

const aScript = {
  id: 'example-script',
  steps: [
    { kind: 'thought', text: 'Thinking.' },
    { kind: 'message', text: 'Working.' },
    { kind: 'write_file', path: 'src/example.js', content: 'export {};\n' },
  ],
  end: 'end_turn',
};

describe('parseSessionScript', () => {
  it('accepts messages, thoughts, file writes and an end reason', () => {
    expect(parseSessionScript(aScript)).toEqual({ ok: true, value: aScript });
  });

  it.each([
    ['an ID with capitals', { ...aScript, id: 'Example' }, 'id'],
    ['an unknown step', { ...aScript, steps: [{ kind: 'run', text: 'rm' }] }, 'steps.0.kind'],
    ['an empty message', { ...aScript, steps: [{ kind: 'message', text: '' }] }, 'steps.0.text'],
    [
      'cancelled as an end, which only the client can cause',
      { ...aScript, end: 'cancelled' },
      'end',
    ],
    ['an extra field', { ...aScript, author: 'someone' }, 'script'],
  ])('refuses %s', (_name, input, where) => {
    expect(refusal(parseSessionScript(input))).toMatch(new RegExp(`^${where} `));
  });

  it.each([
    '/etc/passwd',
    '../outside.js',
    'src/../../outside.js',
    './src/example.js',
    'src//example.js',
    'src/',
    'example.js:stream',
    'src\\example.js',
    'src/example\u0000.js',
  ])('refuses to write to %j, which could leave the session folder', (path) => {
    const script = { ...aScript, steps: [{ kind: 'write_file', path, content: '' }] };
    expect(refusal(parseSessionScript(script))).toMatch(/^steps\.0\.path /);
  });

  it('refuses a file over 1 MiB', () => {
    const content = 'x'.repeat(1024 * 1024 + 1);
    const script = { ...aScript, steps: [{ kind: 'write_file', path: 'big.txt', content }] };
    expect(parseSessionScript(script)).toMatchObject({
      ok: false,
      error: { message: 'steps.0.content is over 1 MiB' },
    });
  });
});

describe('parseScriptCatalogue', () => {
  it('finds scripts by ID', () => {
    const catalogue = parseScriptCatalogue([aScript, { ...aScript, id: 'other-script' }]);
    expect(catalogue.ok && [...catalogue.value.keys()]).toEqual(['example-script', 'other-script']);
  });

  it('refuses two scripts with one ID, and says which', () => {
    expect(parseScriptCatalogue([aScript, aScript])).toEqual({
      ok: false,
      error: {
        code: 'InvalidSessionScript',
        message: 'scripts.1: the ID example-script is used twice',
      },
    });
  });

  it('says which script is invalid', () => {
    const catalogue = parseScriptCatalogue([aScript, { ...aScript, id: '' }]);
    expect(catalogue.ok ? undefined : catalogue.error.message).toMatch(/^scripts\.1: id /);
  });
});

describe('builtInScripts', () => {
  it('holds the scripts tests and the demo name', () => {
    expect([...builtInScripts().keys()]).toEqual([
      'add-greeting',
      'work-ticket',
      'plan-brief',
      'refuse',
      'demo-plan',
      'demo-farewell-plan',
      'demo-farewell',
      'demo-names',
      'demo-conversation',
      'demo-command',
      'demo-readme',
    ]);
  });
});
