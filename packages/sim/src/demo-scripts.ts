// The scripted sessions of the demo (docs/demo.md): a planner that splits the demo's brief into
// five tickets, and one script per ticket, for the project started from the Node.js starter seed.
// Each build writes real code and its tests. The name formatter's first attempt has a bug its own
// test catches, so the demo shows a retry. Every person named here is invented.

const lines = (...text: readonly string[]) => `${text.join('\n')}\n`;

const write = (path: string, content: string) => ({ kind: 'write_file', path, content });
const say = (text: string) => ({ kind: 'message', text });
const call = (tool: string, input: Readonly<Record<string, unknown>> = {}) => ({
  kind: 'call_tool',
  tool,
  arguments: input,
});

interface DemoTicket {
  readonly key: string;
  readonly title: string;
  readonly lane: 'backend' | 'frontend' | 'docs';
  readonly does: string;
  readonly blockedBy: readonly string[];
  readonly files: readonly ReturnType<typeof write>[];
  /** What the first attempt writes instead, where it fails. */
  readonly firstFiles?: readonly ReturnType<typeof write>[];
}

const farewell: DemoTicket = {
  key: 'farewell',
  title: 'Add a farewell function',
  lane: 'backend',
  does: 'Add src/farewell.js, which says goodbye to a person by name, with tests.',
  blockedBy: [],
  files: [
    write(
      'src/farewell.js',
      lines(
        '/**',
        ' * Says goodbye to someone by name.',
        ' *',
        ' * @param {string} name',
        ' * @returns {string}',
        ' */',
        'export function farewell(name) {',
        '  const trimmed = name.trim();',
        "  if (trimmed === '') {",
        "    throw new RangeError('A name is needed to say goodbye.');",
        '  }',
        '  return `Goodbye, ${trimmed}!`;',
        '}',
      ),
    ),
    write(
      'test/farewell.test.js',
      lines(
        "import assert from 'node:assert/strict';",
        "import { describe, it } from 'node:test';",
        "import { farewell } from '../src/farewell.js';",
        '',
        "describe('farewell', () => {",
        "  it('says goodbye by name', () => {",
        "    assert.equal(farewell(' Robin '), 'Goodbye, Robin!');",
        '  });',
        '',
        "  it('refuses an empty name', () => {",
        "    assert.throws(() => farewell(' '), RangeError);",
        '  });',
        '});',
      ),
    ),
  ],
};

const namesModule = (split: string) =>
  write(
    'src/names.js',
    lines(
      '/**',
      ' * Writes a name with one space between words, each starting with a capital.',
      ' *',
      ' * @param {string} name',
      ' * @returns {string}',
      ' */',
      'export function formatName(name) {',
      '  return name',
      `    ${split}`,
      '    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))',
      "    .join(' ');",
      '}',
    ),
  );

const namesTest = write(
  'test/names.test.js',
  lines(
    "import assert from 'node:assert/strict';",
    "import { describe, it } from 'node:test';",
    "import { formatName } from '../src/names.js';",
    '',
    "describe('formatName', () => {",
    "  it('capitalises each word', () => {",
    "    assert.equal(formatName('robin example'), 'Robin Example');",
    '  });',
    '',
    "  it('ignores extra spaces', () => {",
    "    assert.equal(formatName('  robin   example '), 'Robin Example');",
    '  });',
    '});',
  ),
);

const names: DemoTicket = {
  key: 'names',
  title: 'Format people’s names',
  lane: 'backend',
  does: 'Add src/names.js, which tidies the spaces and capitals of a name, with tests.',
  blockedBy: [],
  files: [namesModule('.trim()\n    .split(/\\s+/)'), namesTest],
  // Splits on single spaces only, so extra spaces survive and the test fails.
  firstFiles: [namesModule(".split(' ')"), namesTest],
};

const conversation: DemoTicket = {
  key: 'conversation',
  title: 'Combine greeting and farewell',
  lane: 'backend',
  does: 'Add src/conversation.js, which greets and says goodbye to a formatted name, with tests.',
  blockedBy: ['farewell', 'names'],
  files: [
    write(
      'src/conversation.js',
      lines(
        "import { farewell } from './farewell.js';",
        "import { greeting } from './greeting.js';",
        "import { formatName } from './names.js';",
        '',
        '/**',
        ' * What to say to someone on arrival and on leaving.',
        ' *',
        ' * @param {string} name',
        ' * @returns {string[]}',
        ' */',
        'export function conversation(name) {',
        '  const formatted = formatName(name);',
        '  return [greeting(formatted), farewell(formatted)];',
        '}',
      ),
    ),
    write(
      'test/conversation.test.js',
      lines(
        "import assert from 'node:assert/strict';",
        "import { it } from 'node:test';",
        "import { conversation } from '../src/conversation.js';",
        '',
        "it('greets and says goodbye to the formatted name', () => {",
        "  assert.deepEqual(conversation('robin example'), [",
        "    'Hello, Robin Example!',",
        "    'Goodbye, Robin Example!',",
        '  ]);',
        '});',
      ),
    ),
  ],
};

const command: DemoTicket = {
  key: 'command',
  title: 'Add a greet command',
  lane: 'frontend',
  does: 'Add bin/greet.js, which prints the conversation for the name it is given, with tests.',
  blockedBy: ['conversation'],
  files: [
    write(
      'bin/greet.js',
      lines(
        "import { conversation } from '../src/conversation.js';",
        '',
        'const words = process.argv.slice(2);',
        'if (words.length === 0) {',
        "  console.error('Usage: node bin/greet.js <name>');",
        '  process.exitCode = 1;',
        '} else {',
        "  for (const line of conversation(words.join(' '))) {",
        '    console.log(line);',
        '  }',
        '}',
      ),
    ),
    write(
      'test/greet.test.js',
      lines(
        "import assert from 'node:assert/strict';",
        "import { execFileSync } from 'node:child_process';",
        "import { it } from 'node:test';",
        "import { fileURLToPath } from 'node:url';",
        '',
        "const command = fileURLToPath(new URL('../bin/greet.js', import.meta.url));",
        '',
        "it('prints the conversation', () => {",
        "  const printed = execFileSync(process.execPath, [command, 'robin'], { encoding: 'utf8' });",
        "  assert.equal(printed, 'Hello, Robin!\\nGoodbye, Robin!\\n');",
        '});',
      ),
    ),
  ],
};

const readme: DemoTicket = {
  key: 'readme',
  title: 'Document the greet command',
  lane: 'docs',
  does: 'Describe the greet command in the README, with a test that keeps it there.',
  blockedBy: ['command'],
  files: [
    write(
      'README.md',
      lines(
        '# node-starter',
        '',
        'A small Node.js project with no dependencies.',
        '',
        '## Greet someone',
        '',
        '```sh',
        'node bin/greet.js robin example',
        '```',
        '',
        '## Tests',
        '',
        '```sh',
        'npm test',
        '```',
      ),
    ),
    write(
      'test/readme.test.js',
      lines(
        "import assert from 'node:assert/strict';",
        "import { readFileSync } from 'node:fs';",
        "import { it } from 'node:test';",
        '',
        "it('documents the greet command', () => {",
        "  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');",
        '  assert.match(readme, /node bin\\/greet\\.js/);',
        '});',
      ),
    ),
  ],
};

/** The demo's tickets, each after every ticket it waits for. */
const tickets = [farewell, names, conversation, command, readme];

const scriptId = (ticket: DemoTicket) => `demo-${ticket.key}`;

function buildSteps(ticket: DemoTicket, files: DemoTicket['files']) {
  return [
    call('get_ticket'),
    call('list_dependencies'),
    say(`Read the ticket. ${ticket.does}`),
    call('post_progress', { text: `Working on: ${ticket.title}` }),
    ...files,
    call('attach_artifact', { name: 'Notes', text: ticket.does }),
    call('request_review', { summary: `${ticket.title}: ready to look at.` }),
  ];
}

const ticketScripts = tickets.map((ticket) => ({
  id: scriptId(ticket),
  steps: buildSteps(ticket, ticket.files),
  ...(ticket.firstFiles === undefined
    ? {}
    : { first_attempt: buildSteps(ticket, ticket.firstFiles) }),
  qa: [
    call('get_ticket'),
    call('post_progress', { text: `Checking: ${ticket.title}` }),
    say('The work does what the ticket asks. Nothing to correct.'),
  ],
  end: 'end_turn',
}));

const planOf = (planned: readonly DemoTicket[]) =>
  call('propose_plan', {
    tickets: planned.map((ticket) => ({
      key: ticket.key,
      title: ticket.title,
      lane: ticket.lane,
      // The line picks the ticket's script, as the simulated agent reads its prompt.
      description: `${ticket.does}\n\nscript: ${scriptId(ticket)}`,
      blocked_by: ticket.blockedBy,
    })),
  });

/** The demo's scripts, as data the catalogue parses like any other. */
export const demoScripts: readonly unknown[] = [
  {
    id: 'demo-plan',
    steps: [
      { kind: 'thought', text: 'I will split the brief into small tickets, in order.' },
      planOf(tickets),
      say(`Proposed a plan of ${String(tickets.length)} tickets.`),
    ],
    end: 'end_turn',
  },
  // The first ticket alone, for a test in which another agent builds it.
  {
    id: 'demo-farewell-plan',
    steps: [planOf([farewell]), say('Proposed a plan of one ticket.')],
    end: 'end_turn',
  },
  ...ticketScripts,
];
