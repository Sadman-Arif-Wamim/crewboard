import { addVirtualAuthenticator } from '../support/authenticator.ts';
import { expect, test } from '../support/test.ts';

// Against the real stack: the workflow a request starts is in that request's trace in Jaeger
// (ADR 0039). The person and their passkey are made here and thrown away.

const jaegerPort = process.env['CREWBOARD_JAEGER_UI_PORT'] ?? '16686';

interface JaegerTraces {
  readonly data: readonly {
    readonly spans: readonly { readonly operationName: string }[];
  }[];
}

test('creating a project traces its workflow with the request', async ({ page, request }) => {
  await addVirtualAuthenticator(page);
  await page.goto('/sign-in');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Display name').fill(`Example Person ${String(Date.now())}`);
  await page.getByRole('button', { name: 'Create a passkey' }).click();
  await page.getByRole('button', { name: 'Create project' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create project' });
  await dialog.getByLabel('Name').fill('Traced project');
  await dialog.getByRole('button', { name: 'Create project' }).click();
  await expect(dialog).toBeHidden();

  // Spans are exported in batches and Jaeger ingests them later, so ask until they are there.
  await expect
    .poll(
      async () => {
        const found = await request.get(
          `http://localhost:${jaegerPort}/api/traces?service=crewboard-worker&operation=RunWorkflow%3AprovisionRepository&lookback=1h&limit=20`,
          { timeout: 5_000 },
        );
        if (!found.ok()) {
          return false;
        }
        const { data } = (await found.json()) as JaegerTraces;
        return data.some(({ spans }) =>
          spans.some((span) => span.operationName === 'POST /v1/orgs/:org_id/projects'),
        );
      },
      { timeout: 45_000, intervals: [1_000] },
    )
    .toBe(true);
});
