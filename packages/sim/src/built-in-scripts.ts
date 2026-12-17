// The scripts every simulated agent knows. Tests, the demo and phase 1's pipelines name one in
// the prompt. Each is plain data, parsed like any other script.
import { parseScriptCatalogue, type ScriptCatalogue } from './script.ts';

const scripts: readonly unknown[] = [
  {
    id: 'add-greeting',
    steps: [
      { kind: 'thought', text: 'The ticket asks for a greeting function. I will add one module.' },
      { kind: 'message', text: 'Adding a greeting module.' },
      {
        kind: 'write_file',
        path: 'src/greeting.js',
        content: 'export function greeting(name) {\n  return `Hello, ${name}!`;\n}\n',
      },
      { kind: 'message', text: 'Added src/greeting.js with a greeting function.' },
    ],
    end: 'end_turn',
  },
  {
    id: 'work-ticket',
    steps: [
      { kind: 'call_tool', tool: 'get_ticket', arguments: {} },
      { kind: 'call_tool', tool: 'list_dependencies', arguments: {} },
      { kind: 'message', text: 'Read the ticket. Adding a greeting module.' },
      {
        kind: 'call_tool',
        tool: 'post_progress',
        arguments: { text: 'Read the ticket; adding a greeting module.' },
      },
      {
        kind: 'write_file',
        path: 'src/greeting.js',
        content: 'export function greeting(name) {\n  return `Hello, ${name}!`;\n}\n',
      },
      {
        kind: 'call_tool',
        tool: 'attach_artifact',
        arguments: { name: 'Notes', text: 'Added src/greeting.js, which greets a person by name.' },
      },
      {
        kind: 'call_tool',
        tool: 'request_review',
        arguments: { summary: 'Added a greeting function. Please look at src/greeting.js.' },
      },
    ],
    end: 'end_turn',
  },
  {
    id: 'refuse',
    steps: [{ kind: 'message', text: 'I cannot do this ticket as written.' }],
    end: 'refusal',
  },
];

/** The built-in scripts, by ID. */
export function builtInScripts(): ScriptCatalogue {
  const catalogue = parseScriptCatalogue(scripts);
  if (!catalogue.ok) {
    throw new Error(`A built-in script is invalid: ${catalogue.error.message}`);
  }
  return catalogue.value;
}
