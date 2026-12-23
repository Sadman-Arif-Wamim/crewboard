// Sends one request to a model's server and reads its answer line by line as it arrives. Uses
// Node's own client: in the sandbox NODE_USE_ENV_PROXY sends its connections through the runner's
// gateway (ADR 0045), https ones through a tunnel with the certificate checked here. It has no time
// limit of its own, where fetch gives up on a server that thinks for five minutes. A redirect is an
// answer like any other than 200, never followed.
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { err, type Result } from '@crewboard/kernel';
import type { RunFailure } from '../limits.ts';

/** Far more than a reply can take, each piece of it wrapped in a line of JSON. */
const maxAnswerCharacters = 16 * 1024 * 1024;

export interface LinesRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  /** How long the server may send nothing, its first byte included. */
  readonly silenceMs: number;
  readonly signal: AbortSignal;
}

export const modelFailed = (message: string) => err({ code: 'ModelFailed' as const, message });

/** The line's JSON; undefined if it is none, which no schema here takes. */
export function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function statusMessage(status: number): string {
  const answered = `The model server answered ${String(status)}.`;
  switch (status) {
    case 401:
    case 403:
      return `${answered} Check the engine’s key, and that its allow_hosts lists the server.`;
    case 404:
      return `${answered} Check that it has the model, and the address in the engine’s settings.`;
    default:
      return answered;
  }
}

/** A system error's code, such as ECONNREFUSED. Its message is left out: it holds the address. */
function codeOf(error: Error): string {
  const code = 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,60}$/.test(code) ? ` (${code})` : '';
}

/**
 * Posts the body as JSON and hands each line of the answer to `onLine`, until that answers a result.
 * Rejects with the signal's reason once it aborts.
 */
export async function postForLines<T>(
  options: LinesRequest,
  onLine: (line: string) => Result<T, RunFailure> | undefined,
): Promise<Result<T, RunFailure>> {
  const { url, signal, silenceMs } = options;
  signal.throwIfAborted();
  const body = JSON.stringify(options.body);
  const send = url.startsWith('https:') ? httpsRequest : httpRequest;

  let timer: NodeJS.Timeout | undefined;
  let stop: () => void = () => undefined;
  try {
    return await new Promise<Result<T, RunFailure>>((resolve, reject) => {
      const request = send(url, {
        method: 'POST',
        headers: {
          ...options.headers,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      });
      const onAbort = () => {
        // The caller's own reason, whatever it is.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      stop = () => {
        signal.removeEventListener('abort', onAbort);
        request.destroy();
      };
      const heard = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          const seconds = String(Math.round(silenceMs / 1_000));
          resolve(modelFailed(`The model server sent nothing for ${seconds} seconds.`));
        }, silenceMs);
      };
      const broken = () => {
        resolve(modelFailed('The model server closed the connection before its reply was whole.'));
      };

      const read = (answer: IncomingMessage) => {
        let waiting = '';
        let characters = 0;
        const finish = (line: string) => {
          const result = line.trim() === '' ? undefined : onLine(line);
          if (result !== undefined) {
            resolve(result);
          }
          return result !== undefined;
        };
        answer.setEncoding('utf8');
        answer.on('data', (chunk: string) => {
          heard();
          characters += chunk.length;
          if (characters > maxAnswerCharacters) {
            resolve(modelFailed('The model server’s answer is too long.'));
            request.destroy();
            return;
          }
          const lines = (waiting + chunk).split('\n');
          waiting = lines.pop() ?? '';
          lines.some(finish);
        });
        answer.on('end', () => {
          if (!finish(waiting)) {
            broken();
          }
        });
        answer.on('error', broken);
      };

      request.on('response', (answer) => {
        if (answer.statusCode !== 200) {
          resolve(modelFailed(statusMessage(answer.statusCode ?? 0)));
          return;
        }
        read(answer);
      });
      request.on('error', (error) => {
        resolve(modelFailed(`The model server could not be reached${codeOf(error)}.`));
      });
      heard();
      request.end(body);
    });
  } finally {
    clearTimeout(timer);
    stop();
  }
}
