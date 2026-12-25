import type { Answer } from './api.ts';

export interface BundleUpload {
  readonly organizationId: string;
  readonly projectId: string;
  readonly file: Blob;
  /** The same for every try at sending this file, so a lost answer never starts two imports. */
  readonly idempotencyKey: string;
  readonly onProgress: (sent: number, total: number) => void;
  readonly signal: AbortSignal;
}

function textField(body: unknown, name: string): string | undefined {
  const value: unknown =
    typeof body === 'object' && body !== null ? Reflect.get(body, name) : undefined;
  return typeof value === 'string' ? value : undefined;
}

/**
 * Sends a bundle. An XMLHttpRequest and not the SDK's fetch, because only it reports how much of a
 * body has been sent. The browser reads the file as it goes and never holds it whole. Rejects when
 * the server could not be reached, or answered with a fault of its own.
 */
export function uploadBundle(upload: BundleUpload): Promise<Answer<undefined>> {
  return new Promise((resolve, reject) => {
    upload.signal.throwIfAborted();
    // eslint-disable-next-line no-restricted-globals -- the SDK cannot report progress; see above.
    const request = new XMLHttpRequest();
    const abort = () => {
      request.abort();
    };
    upload.signal.addEventListener('abort', abort, { once: true });
    request.upload.addEventListener('progress', (event) => {
      upload.onProgress(event.loaded, event.total);
    });
    request.addEventListener('loadend', () => {
      upload.signal.removeEventListener('abort', abort);
      if (request.status === 202) {
        resolve({ kind: 'ok', value: undefined });
        return;
      }
      const code = textField(request.response, 'code');
      // Without a code it is no answer of crewboard's, such as a proxy's or a lost connection.
      if (code === undefined || request.status === 500) {
        reject(new Error(`Uploading a bundle answered ${String(request.status)}.`));
        return;
      }
      const detail = textField(request.response, 'detail');
      const said = detail === undefined ? {} : { detail };
      resolve({ kind: 'refused', status: request.status, code, ...said });
    });
    const { organizationId, projectId } = upload;
    request.open('POST', `/v1/orgs/${organizationId}/projects/${projectId}/imports/bundle`);
    request.responseType = 'json';
    request.setRequestHeader('content-type', 'application/x-git-bundle');
    request.setRequestHeader('idempotency-key', upload.idempotencyKey);
    request.send(upload.file);
  });
}
