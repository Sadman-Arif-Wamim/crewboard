import { randomBytes } from 'node:crypto';
import type { APIRequestContext } from '@playwright/test';
import { addVirtualAuthenticator } from '../support/authenticator.ts';
import { expect, test } from '../support/test.ts';

// Against the real stack: the workflow a request starts is in that request's trace in Jaeger
// (ADR 0039), and that trace links to the one the browser sent without continuing it (ADR 0041).
// The person and their passkey are made here and thrown away.

const jaeger = `http://localhost:${process.env['CREWBOARD_JAEGER_UI_PORT'] ?? '16686'}/api`;

interface JaegerTrace {
  readonly traceID: string;
  readonly spans: readonly {
    readonly operationName: string;
    readonly processID: string;
    /** A span's parent and its links, which name other traces. */
    readonly references?: readonly { readonly traceID: string }[];
  }[];
  readonly processes: Readonly<Record<string, { readonly serviceName: string }>>;
}

/** What Jaeger answers to a query: its data, or why there is none. */
async function ask(
  request: APIRequestContext,
  path: string,
): Promise<{ readonly data: unknown } | { readonly failed: string }> {
  try {
    const found = await request.get(`${jaeger}${path}`, { timeout: 5_000 });
    if (!found.ok()) {
      return { failed: `HTTP ${String(found.status())}` };
    }
    return { data: ((await found.json()) as { readonly data: unknown }).data };
  } catch (error) {
    return { failed: String(error) };
  }
}

/** Each trace's ID with its spans' service and name, and nothing else of them. */
function namesOf(answer: Awaited<ReturnType<typeof ask>>): unknown {
  if ('failed' in answer) {
    return answer.failed;
  }
  return ((answer.data ?? []) as readonly JaegerTrace[]).map((trace) => ({
    traceId: trace.traceID,
    spans: trace.spans.map(
      (span) =>
        `${trace.processes[span.processID]?.serviceName ?? 'unknown'}: ${span.operationName}`,
    ),
  }));
}

/** Printed when the trace never shows up, so the failure says what Jaeger did hold. */
async function report(request: APIRequestContext, traceId: string): Promise<void> {
  const services = await ask(request, '/services');
  const found = {
    services: 'failed' in services ? services.failed : services.data,
    trace: namesOf(await ask(request, `/traces/${traceId}`)),
    recentServerTraces: namesOf(await ask(request, '/traces?service=crewboard-server&limit=10')),
    recentWorkerTraces: namesOf(await ask(request, '/traces?service=crewboard-worker&limit=10')),
  };
  process.stdout.write(
    `\nWhat Jaeger held for trace ${traceId}:\n${JSON.stringify(found, null, 2)}\n`,
  );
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

  // The server links to an incoming trace, so the test names the one to look for in the links.
  const traceId = randomBytes(16).toString('hex');
  await page.setExtraHTTPHeaders({
    traceparent: `00-${traceId}-${randomBytes(8).toString('hex')}-01`,
  });
  await dialog.getByRole('button', { name: 'Create project' }).click();
  await expect(dialog).toBeHidden();
  await page.setExtraHTTPHeaders({});

  // Spans are exported in batches and Jaeger ingests them later, so ask until they are there.
  try {
    await expect
      .poll(
        async () => {
          const operation = 'POST /v1/orgs/:org_id/projects';
          const answer = await ask(
            request,
            `/traces?service=crewboard-server&operation=${encodeURIComponent(operation)}&limit=20`,
          );
          const traces = 'data' in answer ? ((answer.data ?? []) as readonly JaegerTrace[]) : [];
          const linked = traces.find((trace) =>
            trace.spans.some(
              (span) =>
                span.operationName === operation &&
                span.references?.some((reference) => reference.traceID === traceId),
            ),
          );
          return (
            linked !== undefined &&
            linked.traceID !== traceId &&
            linked.spans.some((span) => span.operationName === 'RunWorkflow:provisionRepository')
          );
        },
        { timeout: 45_000, intervals: [1_000] },
      )
      .toBe(true);
  } catch (error) {
    await report(request, traceId);
    throw error;
  }
});
