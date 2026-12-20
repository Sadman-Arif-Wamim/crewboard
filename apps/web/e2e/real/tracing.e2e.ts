import { randomBytes } from 'node:crypto';
import type { APIRequestContext, APIResponse, Page } from '@playwright/test';
import { addVirtualAuthenticator } from '../support/authenticator.ts';
import { expect, test } from '../support/test.ts';
import { jaegerUrl, readTrace, traceUrl } from './jaeger.ts';

// Against the real stack: the workflow a request starts is in that request's trace in Jaeger
// (ADR 0039), and that trace links to the one the browser sent without continuing it (ADR 0041).
// The person and their passkey are made here and thrown away.

const requestSpanName = 'POST /v1/orgs/:org_id/projects';
const workflowSpanName = 'RunWorkflow:provisionRepository';

interface JaegerSpan {
  readonly operationName: string;
  /** A span's parent and its links, which name other traces. */
  readonly references?: readonly { readonly traceID: string }[];
}

/** The spans Jaeger holds of a trace; none until it holds the trace. */
async function spansOf(
  request: APIRequestContext,
  traceId: string,
): Promise<readonly JaegerSpan[]> {
  const found = await readTrace(request, traceId);
  if (!found.ok()) {
    return [];
  }
  const body = (await found.json()) as {
    readonly data: readonly { readonly spans: readonly JaegerSpan[] }[];
  };
  return body.data.flatMap((trace) => trace.spans);
}

/** The trace ID the server recorded on the project's `project.created` event, from the live feed. */
function projectTraceId(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const me = (await (await fetch('/v1/me', { signal: AbortSignal.timeout(10_000) })).json()) as {
      readonly organizations: readonly { readonly id: string }[];
    };
    const orgId = me.organizations[0]?.id ?? '';
    return new Promise<string>((resolve, reject) => {
      const feed = new EventSource(`/v1/orgs/${orgId}/events/stream?after=0`);
      const timer = setTimeout(() => {
        feed.close();
        reject(new Error('The feed sent no project.created event.'));
      }, 10_000);
      feed.onmessage = (message: MessageEvent<string>) => {
        const event = JSON.parse(message.data) as {
          readonly type: string;
          readonly trace_id: string;
        };
        if (event.type === 'project.created') {
          clearTimeout(timer);
          feed.close();
          resolve(event.trace_id);
        }
      };
    });
  });
}

/** Prints a query's URL, status and the start of its body; answers the body if it succeeded. */
async function show(url: string, query: Promise<APIResponse>): Promise<string | undefined> {
  try {
    const found = await query;
    const body = await found.text();
    process.stdout.write(`GET ${url}\n  ${String(found.status())} ${body.slice(0, 300)}\n`);
    return found.ok() ? body : undefined;
  } catch (error) {
    process.stdout.write(`GET ${url}\n  failed: ${String(error)}\n`);
    return undefined;
  }
}

/** Each listed span's trace, name and linked traces, from a body of `/api/v3/traces`. */
function listedSpans(body: string) {
  const { result } = JSON.parse(body) as {
    readonly result?: {
      readonly resourceSpans?: readonly {
        readonly scopeSpans?: readonly {
          readonly spans?: readonly {
            readonly traceId: string;
            readonly name: string;
            readonly links?: readonly { readonly traceId: string }[];
          }[];
        }[];
      }[];
    };
  };
  return (result?.resourceSpans ?? [])
    .flatMap((resource) => resource.scopeSpans ?? [])
    .flatMap((scope) => scope.spans ?? [])
    .map((span) => ({
      traceId: span.traceId,
      name: span.name,
      links: (span.links ?? []).map((link) => link.traceId),
    }));
}

/** Printed when the check fails, so the log says what Jaeger did hold. */
async function report(
  request: APIRequestContext,
  sentTraceId: string,
  requestTraceId: string | undefined,
): Promise<void> {
  const get = (url: string) => show(url, request.get(url, { timeout: 5_000 }));
  process.stdout.write(
    `\nSent trace ${sentTraceId}; the request's trace is ${requestTraceId ?? 'unknown'}.\n`,
  );
  await get(`${jaegerUrl}/api/v3/services`);
  const window = new URLSearchParams({
    'query.startTimeMin': new Date(Date.now() - 10 * 60_000).toISOString(),
    'query.startTimeMax': new Date().toISOString(),
    'query.searchDepth': '10',
  });
  let held: string | undefined;
  for (const service of ['crewboard-server', 'crewboard-worker']) {
    window.set('query.serviceName', service);
    const body = await get(`${jaegerUrl}/api/v3/traces?${window.toString()}`);
    if (body !== undefined) {
      const spans = listedSpans(body);
      held ??= spans[0]?.traceId;
      process.stdout.write(`  recent spans: ${JSON.stringify(spans.slice(0, 40))}\n`);
    }
  }
  // One read exactly as the gate test makes it, of a trace Jaeger listed if it listed any.
  const known = held ?? requestTraceId;
  if (known !== undefined) {
    await show(traceUrl(known), readTrace(request, known));
  }
}

test('creating a project traces its workflow with the request', async ({ page, request }) => {
  // Above the poll below, with room for the sign-up before it and the report after it.
  test.setTimeout(90_000);
  await addVirtualAuthenticator(page);
  await page.goto('/sign-in');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Display name').fill(`Example Person ${String(Date.now())}`);
  await page.getByRole('button', { name: 'Create a passkey' }).click();
  await page.getByRole('button', { name: 'Create project' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create project' });
  await dialog.getByLabel('Name').fill('Traced project');

  // The server links to an incoming trace without continuing it.
  const sentTraceId = randomBytes(16).toString('hex');
  await page.setExtraHTTPHeaders({
    traceparent: `00-${sentTraceId}-${randomBytes(8).toString('hex')}-01`,
  });
  await dialog.getByRole('button', { name: 'Create project' }).click();
  await expect(dialog).toBeHidden();
  await page.setExtraHTTPHeaders({});

  let requestTraceId: string | undefined;
  try {
    const traceId = await projectTraceId(page);
    requestTraceId = traceId;
    expect(traceId, 'the request starts a trace of its own').not.toBe(sentTraceId);

    // Spans are exported in batches and Jaeger ingests them later, so ask until they are there.
    await expect
      .poll(
        async () => {
          const names = (await spansOf(request, traceId)).map((span) => span.operationName);
          return [requestSpanName, workflowSpanName].filter((name) => names.includes(name));
        },
        { message: 'the workflow is in the request’s trace', timeout: 45_000, intervals: [1_000] },
      )
      .toEqual([requestSpanName, workflowSpanName]);

    const requestSpan = (await spansOf(request, traceId)).find(
      (span) => span.operationName === requestSpanName,
    );
    expect(
      requestSpan?.references?.map((reference) => reference.traceID),
      'the request span links to the sent trace',
    ).toContain(sentTraceId);
  } catch (error) {
    await report(request, sentTraceId, requestTraceId);
    throw error;
  }
});
