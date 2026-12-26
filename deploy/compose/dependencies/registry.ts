// A package registry of the tests' own: it serves one package, made here, and nothing else. No test
// of setup reaches the internet.
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { dependency, tarballPath } from './project.ts';

/** One file of a tar archive: a header of 512 bytes, then its bytes filled up to 512 again. */
function tarEntry(name: string, text: string): Buffer {
  const body = Buffer.from(text);
  const header = Buffer.alloc(512);
  const octal = (value: number, length: number) =>
    `${value.toString(8).padStart(length - 1, '0')}\0`;
  header.write(name, 0);
  header.write(octal(0o644, 8), 100);
  header.write(octal(0, 8), 108);
  header.write(octal(0, 8), 116);
  header.write(octal(body.length, 12), 124);
  header.write(octal(0, 12), 136);
  // The checksum counts its own field as spaces.
  header.write(' '.repeat(8), 148);
  header.write('0', 156);
  header.write('ustar\0' + '00', 257);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

const manifest = { ...dependency, type: 'module', main: 'index.js' };
const tarball = gzipSync(
  Buffer.concat([
    tarEntry('package/package.json', JSON.stringify(manifest)),
    tarEntry('package/index.js', 'export const greet = (name) => `Hello, ${name}!`;\n'),
    Buffer.alloc(1024),
  ]),
);

const server = createServer((request, response) => {
  if (request.url === tarballPath || request.url === '/healthz') {
    response.end(request.url === tarballPath ? tarball : 'ok');
    return;
  }
  response.writeHead(404).end();
});
server.listen(Number(process.argv[2] ?? 4873), '0.0.0.0');
