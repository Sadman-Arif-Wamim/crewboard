// The recorder as a program:
//
//   node record.ts <new recording> --upstream http://ollama:11434 [--host 127.0.0.1] [--port 0]
//
// It prints its port as a line of JSON once it listens. It never overwrites a recording.
import { access, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { parseArgs } from 'node:util';
import { createRecorder } from './recorder.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    upstream: { type: 'string' },
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '0' },
  },
});
const [file] = positionals;
if (file === undefined || values.upstream === undefined) {
  throw new Error('Usage: node record.ts <new recording> --upstream <url> [--host] [--port]');
}
const exists = await access(file).then(
  () => true,
  () => false,
);
if (exists) {
  throw new Error(`${file} is there already. Move or delete it to record anew.`);
}

const server = createRecorder({
  upstream: values.upstream.replace(/\/+$/, ''),
  about: 'A run with a real model.',
  date: new Date().toISOString().slice(0, 10),
  save: (recording) => writeFile(file, `${JSON.stringify(recording, null, 2)}\n`),
  log: (line) => process.stderr.write(`${line}\n`),
});
server.listen(Number(values.port), values.host, () => {
  // Safe: a server listening on a TCP port has an AddressInfo.
  const { port } = server.address() as AddressInfo;
  process.stdout.write(`${JSON.stringify({ port })}\n`);
});
