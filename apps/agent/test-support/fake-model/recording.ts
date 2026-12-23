// A recording: the requests a run sends to its model, in order, and what the fake answers to each.
// It is a JSON file that people read and edit, so a message's text is a list of lines.
import { z } from 'zod';

/** Ways for a model's server to go wrong. The rest of what can go wrong is a reply's text. */
export const faults = ['status-500', 'closed', 'silence'] as const;
export type Fault = (typeof faults)[number];

const replySchema = z.union([
  /** The reply's JSON. */
  z.strictObject({ json: z.unknown() }),
  /** Text as it is, such as text that is not JSON. */
  z.strictObject({ text: z.string() }),
  /** The start of a reply that reached the most a model may write. */
  z.strictObject({ cut_off: z.string() }),
  z.strictObject({ fault: z.enum(faults) }),
]);
export type Reply = z.infer<typeof replySchema>;

const requestSchema = z.looseObject({
  messages: z.array(z.strictObject({ role: z.string(), content: z.array(z.string()) })),
});

export const recordingSchema = z.strictObject({
  /**
   * Where the replies come from. `handwritten`: a person made them up, so they show what the agent
   * does with a reply and nothing about any model. `recorded`: a real model gave them.
   */
  origin: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('handwritten') }),
    z.strictObject({
      kind: z.literal('recorded'),
      model: z.string(),
      digest: z.string(),
      server: z.string(),
      date: z.iso.date(),
    }),
  ]),
  /** What the recording is for, in a sentence. */
  about: z.string(),
  exchanges: z
    .array(z.strictObject({ path: z.string(), request: requestSchema, reply: replySchema }))
    .min(1),
});
export type Recording = z.infer<typeof recordingSchema>;

/**
 * Names random tag IDs by the order in which they first appear, across a run's requests: the one
 * thing that differs between two runs. An ID that changes within a run gets another name, and so
 * does not match.
 */
export function createIdNames(): (text: string) => string {
  const names = new Map<string, string>();
  return (text) =>
    text.replace(/(?<=-)[0-9a-f]{32}(?=>)/g, (id) => {
      const name = names.get(id) ?? `{{id-${String(names.size + 1)}}}`;
      names.set(id, name);
      return name;
    });
}

/** The request's body as a recording holds it. Throws if it is no request to a model. */
export function readRequest(body: string, named: (text: string) => string) {
  const parsed = z
    .looseObject({
      messages: z.array(z.strictObject({ role: z.string(), content: z.string() })),
    })
    .parse(JSON.parse(body));
  const messages = parsed.messages.map(({ role, content }) => ({
    role,
    content: named(content).split('\n'),
  }));
  return { ...parsed, messages };
}
