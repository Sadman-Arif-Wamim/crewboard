// The fake model's server as a program:
//
//   node main.ts <recording> [--host 127.0.0.1] [--port 0] [--fault silence] [--update]
//
// It prints its port as a line of JSON once it listens. With --update it does not check requests but
// writes them into the recording: use it after a prompt was edited, and read the change in git.
import { readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { parseArgs } from 'node:util';
import { faults, recordingSchema } from './recording.ts';
import { createFakeModel } from './server.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '0' },
    fault: { type: 'string' },
    update: { type: 'boolean', default: false },
  },
});
const [file] = positionals;
const fault = faults.find((name) => name === values.fault);
if (file === undefined || (values.fault !== undefined && fault === undefined)) {
  throw new Error('Usage: node main.ts <recording> [--host] [--port] [--fault] [--update]');
}
const recording = recordingSchema.parse(JSON.parse(await readFile(file, 'utf8')));

let saving = Promise.resolve();
const server = createFakeModel({
  ...{ recording, fault },
  onRequest: values.update
    ? (at, request) => {
        const exchange = recording.exchanges[at];
        if (exchange !== undefined) {
          Object.assign(exchange, { request });
          const text = `${JSON.stringify(recording, null, 2)}\n`;
          saving = saving.then(() => writeFile(file, text));
        }
      }
    : undefined,
  log: (line) => process.stderr.write(`${line}\n`),
});
server.listen(Number(values.port), values.host, () => {
  // Safe: a server listening on a TCP port has an AddressInfo.
  const { port } = server.address() as AddressInfo;
  process.stdout.write(`${JSON.stringify({ port })}\n`);
});
