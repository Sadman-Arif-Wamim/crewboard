import type { Page } from '@playwright/test';
import {
  addSavedPasskey,
  addVirtualAuthenticator,
  savedPasskeyCount,
} from '../support/authenticator.ts';
import {
  aFakeApi,
  aFakeInvite,
  aFakeMember,
  aLinkToken,
  exampleOrganizations,
  hashOfLinkToken,
  type FakeApi,
  type FakeLink,
} from '../support/fake-api.ts';
import { expect, organizationSwitcher, test } from '../support/test.ts';

const { example, demo } = exampleOrganizations;
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const invites = (page: Page) => page.getByRole('table', { name: 'Open invites' });

test.describe('an organization’s invites', () => {
  test('makes a link whose token only the browser knows, and copies it', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const api = await aFakeApi(page, { signedIn: true });
    await page.goto('/members');
    await expect(page.getByText('There are no open invites.')).toBeVisible();
    await button(page, 'Create invite link').click();

    const link = await page.getByLabel('New invite link').inputValue();
    const { origin, pathname, hash } = new URL(link);
    expect(origin).toBe(new URL(page.url()).origin);
    expect(pathname).toBe('/join');
    const [invite] = api.state.invites;
    expect(invite?.token_hash).toBe(hashOfLinkToken(hash.slice(1)));
    await expect(invites(page)).toContainText('Ada Example (the link above)');

    await button(page, 'Copy link').click();
    await expect(page.getByRole('status')).toHaveText('Link copied.');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link);

    // Shown this once.
    await page.reload();
    await expect(invites(page)).toBeVisible();
    await expect(page.getByLabel('New invite link')).toHaveCount(0);
  });

  test('selects the link when the browser does not allow copying', async ({ page }) => {
    await aFakeApi(page, { signedIn: true });
    await page.goto('/members');
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', {
        value: () => Promise.reject(new DOMException('Not allowed', 'NotAllowedError')),
      });
    });
    await button(page, 'Create invite link').click();
    await button(page, 'Copy link').click();
    await expect(page.getByText('The link is selected')).toBeVisible();
    const field = page.getByLabel('New invite link');
    expect(await field.evaluate((input: HTMLInputElement) => input.selectionEnd)).toBe(
      (await field.inputValue()).length,
    );
  });

  test('revokes an invite, whoever made it', async ({ page }) => {
    const ben = aFakeMember({ display_name: 'Ben Example', role: 'admin' });
    const api = await aFakeApi(page, {
      ...{ signedIn: true, otherMembers: [ben] },
      invites: [aFakeInvite({ created_by: ben.id }), aFakeInvite()],
    });
    await page.goto('/members');
    await page.getByRole('button', { name: /^Revoke the invite by Ben Example/ }).click();
    await expect(page.getByRole('status')).toHaveText('Invite revoked. Its link no longer works.');
    await expect(page.getByRole('heading', { name: 'Invite people' })).toBeFocused();
    await expect(invites(page)).not.toContainText('Ben Example');
    expect(api.state.invites).toHaveLength(1);
  });

  test('says when there are as many as there can be', async ({ page }) => {
    await aFakeApi(page, {
      signedIn: true,
      invites: Array.from({ length: 20 }, () => aFakeInvite()),
    });
    await page.goto('/members');
    await button(page, 'Create invite link').click();
    await expect(page.getByRole('alert')).toContainText('Revoke one first');
  });

  test('are not shown to members, nor asked for', async ({ page }) => {
    const api = await aFakeApi(page, {
      ...{ signedIn: true, organizations: [{ ...example, role: 'member' }] },
      otherMembers: [aFakeMember({ display_name: 'Cy Example', role: 'admin' })],
    });
    await page.goto('/members');
    await expect(page.getByRole('row', { name: /Cy Example/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Invite people' })).toHaveCount(0);
    expect(api.requests.filter(({ path }) => path.endsWith('/invites'))).toEqual([]);
  });
});

const invitation: FakeLink = {
  organization: { id: demo.id, name: demo.name },
  invited_by: 'Ben Example',
};

/** The token is in no address the page shows or goes back to, and in no request's address. */
function expectTokenNowhere(page: Page, api: FakeApi, token: string) {
  expect(page.url()).not.toContain(token);
  const sent = api.requests.map(({ path, search, headers }) =>
    JSON.stringify([path, search, headers]),
  );
  expect(sent.join('')).not.toContain(token);
}

const storedToken = (page: Page) =>
  page.evaluate(() =>
    [sessionStorage, localStorage]
      .flatMap((storage) =>
        Array.from({ length: storage.length }, (_, index) =>
          storage.getItem(storage.key(index) ?? ''),
        ),
      )
      .join(' '),
  );

test.describe('opening an invite’s link', () => {
  test('takes the token out of the address and the history, and survives a reload', async ({
    page,
  }) => {
    const token = aLinkToken();
    const api = await aFakeApi(page, { links: new Map([[token, invitation]]) });
    await page.goto('/sign-in');
    await expect(page.getByRole('heading', { name: 'Sign in to crewboard' })).toBeVisible();
    await page.goto(`/join#${token}`);

    await expect(page.getByText('Ben Example invites you to join Demo Labs')).toBeVisible();
    await expect(page).toHaveURL('/join');
    await expect(page).toHaveTitle('crewboard · Join an organization');
    await page.reload();
    await expect(page.getByText('Ben Example invites you to join Demo Labs')).toBeVisible();
    expectTokenNowhere(page, api, token);

    await page.goBack();
    await expect(page).toHaveURL('/sign-in');
    await page.goForward();
    await expect(page).toHaveURL('/join');
    // Opening it used nothing up.
    expect(api.state.links.has(token)).toBe(true);
  });

  test('starts over with another link pasted into the same tab', async ({ page }) => {
    const [first, second] = [aLinkToken(), aLinkToken()];
    const api = await aFakeApi(page, {
      links: new Map([
        [first, invitation],
        [second, { ...invitation, invited_by: 'Cy Example' }],
      ]),
    });
    await page.goto(`/join#${first}`);
    await expect(page.getByText('Ben Example invites you')).toBeVisible();
    await page.evaluate((hash) => {
      window.location.hash = hash;
    }, second);
    await expect(page.getByText('Cy Example invites you')).toBeVisible();
    await expect(page).toHaveURL('/join');
    expectTokenNowhere(page, api, second);
  });

  test('says the same of every link that does not work', async ({ page }) => {
    await aFakeApi(page);
    await page.goto(`/join#${aLinkToken()}`);
    await expect(
      page.getByRole('heading', { name: 'This invite link can’t be used' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Go to crewboard' }).click();
    await expect(page).toHaveURL('/sign-in');
  });

  test('asks for the whole link when there is none', async ({ page }) => {
    const api = await aFakeApi(page);
    for (const address of ['/join', '/join#example']) {
      await page.goto(address);
      await expect(
        page.getByRole('heading', { name: 'Open your invite link again' }),
      ).toBeVisible();
      await expect(page).toHaveURL('/join');
    }
    expect(api.requests.filter(({ path }) => path === '/v1/invite/lookup')).toEqual([]);
  });

  test('shows names as text, with what they hide, and wraps long ones', async ({ page }) => {
    const token = aLinkToken();
    await aFakeApi(page, {
      links: new Map([
        [
          token,
          {
            organization: { id: demo.id, name: 'W'.repeat(200) },
            invited_by: '<img src=x onerror=alert(1)>\u202Egpj',
          },
        ],
      ]),
    });
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto(`/join#${token}`);
    await expect(page.getByText('<img src=x onerror=alert(1)>⟨U+202E⟩gpj')).toBeVisible();
    await expect(page.locator('main img')).toHaveCount(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
  });

  test('forgets the link when the person says not now', async ({ page }) => {
    const token = aLinkToken();
    const api = await aFakeApi(page, { links: new Map([[token, invitation]]) });
    await page.goto(`/join#${token}`);
    await button(page, 'Not now').click();
    await expect(page).toHaveURL('/sign-in');
    expect(await storedToken(page)).not.toContain(token);
    await page.goto('/join');
    await expect(page.getByRole('heading', { name: 'Open your invite link again' })).toBeVisible();
    expect(api.state.links.has(token)).toBe(true);
  });
});

test.describe('joining with a new account', () => {
  async function fillIn(page: Page) {
    await page.getByLabel('Display name').fill('Example Guest');
    await button(page, 'Create a passkey and join').click();
  }

  test('creates it in the organization that invited them', async ({ page }) => {
    const token = aLinkToken();
    const api = await aFakeApi(page, { links: new Map([[token, invitation]]) });
    await addVirtualAuthenticator(page);
    await page.goto(`/join#${token}`);
    await expect(page.getByRole('heading', { name: 'You’re invited' })).toBeFocused();
    await fillIn(page);

    await expect(page).toHaveURL('/board');
    await expect(page.getByRole('complementary')).toContainText('Example Guest');
    await expect(page.getByRole('complementary')).toContainText('Demo Labs');
    expect(api.lastSignUp).not.toHaveProperty('organization_name');
    expect(await storedToken(page)).not.toContain(token);
    expectTokenNowhere(page, api, token);
  });

  test('makes no passkey for a link that ended meanwhile', async ({ page }) => {
    const token = aLinkToken();
    const api = await aFakeApi(page, { links: new Map([[token, invitation]]) });
    const authenticator = await addVirtualAuthenticator(page);
    await page.goto(`/join#${token}`);
    await expect(page.getByLabel('Display name')).toBeVisible();
    api.state.links.delete(token);
    await fillIn(page);
    await expect(page.getByText('This invite stopped working before you joined.')).toBeVisible();
    expect(await savedPasskeyCount(authenticator)).toBe(0);
  });

  test('says the passkey is left over when the link ends after it was made', async ({ page }) => {
    const token = aLinkToken();
    const api = await aFakeApi(page, { links: new Map([[token, invitation]]) });
    await addVirtualAuthenticator(page);
    await page.goto(`/join#${token}`);
    // Ends the link between the last look at it and the sign-up.
    await page.route('**/v1/auth/sign-up/invite', async (route) => {
      api.state.links.delete(token);
      await route.fallback();
    });
    await fillIn(page);
    await expect(page.getByText('no account was created')).toBeVisible();
    await expect(page.getByText('you can delete it from your device')).toBeVisible();
  });

  test('leads to signing in when the answer to the sign-up was lost', async ({ page }) => {
    const token = aLinkToken();
    await aFakeApi(page, { links: new Map([[token, invitation]]), losesNextJoin: true });
    await addVirtualAuthenticator(page);
    await page.goto(`/join#${token}`);
    await fillIn(page);
    await expect(page.getByRole('heading', { name: 'Sign in to join' })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('already belongs to an account');
    await button(page, 'Sign in with a passkey').click();
    await expect(page.getByRole('heading', { name: 'You’re a member already' })).toBeVisible();
    await button(page, 'Open the board').click();
    await expect(page).toHaveURL('/board');
    await expect(page.getByRole('complementary')).toContainText('Demo Labs');
  });
});

test.describe('joining with an account', () => {
  test('signs in on the page, shows as whom, and joins on a click', async ({ page }) => {
    const token = aLinkToken();
    const api = await aFakeApi(page, { links: new Map([[token, invitation]]) });
    const authenticator = await addVirtualAuthenticator(page);
    api.state.knownCredentials.add(await addSavedPasskey(authenticator));
    await page.goto(`/join#${token}`);
    await button(page, 'Sign in').click();
    await button(page, 'Sign in with a passkey').click();

    await expect(page.getByText('You’ll join as Ada Example.')).toBeVisible();
    await expect(page).toHaveURL('/join');
    expect(api.state.organizations).toHaveLength(1);
    await button(page, 'Join').click();
    await expect(page).toHaveURL('/board');
    // In several organizations now, and this is the one they chose.
    await expect(organizationSwitcher(page, 'Demo Labs')).toBeVisible();
    expect(await storedToken(page)).not.toContain(token);
  });

  test('joins from no organization', async ({ page }) => {
    const token = aLinkToken();
    await aFakeApi(page, {
      ...{ signedIn: true, organizations: [], links: new Map([[token, invitation]]) },
    });
    await page.goto('/board');
    await expect(page.getByText('open an invite link from one of its admins')).toBeVisible();
    await page.goto(`/join#${token}`);
    await button(page, 'Join').click();
    await expect(page).toHaveURL('/board');
    await expect(page.getByRole('complementary')).toContainText('Demo Labs');
  });

  test('can switch account first, which keeps the link', async ({ page }) => {
    const token = aLinkToken();
    const api = await aFakeApi(page, {
      ...{ signedIn: true, links: new Map([[token, invitation]]) },
    });
    await page.goto(`/join#${token}`);
    await button(page, 'Switch account').click();
    await expect(page.getByLabel('Display name')).toBeVisible();
    await expect(page).toHaveURL('/join');
    await expect(page.getByText('Ben Example invites you to join Demo Labs')).toBeVisible();
    expect(api.state.signedIn).toBe(false);
    expect(api.state.links.has(token)).toBe(true);
  });

  test('tells a member so, and leaves the link unused', async ({ page }) => {
    const token = aLinkToken();
    const api = await aFakeApi(page, {
      ...{ signedIn: true, organizations: [example, demo] },
      links: new Map([[token, invitation]]),
    });
    await page.goto(`/join#${token}`);
    await expect(page.getByRole('heading', { name: 'You’re a member already' })).toBeVisible();
    await expect(button(page, 'Join')).toHaveCount(0);
    await button(page, 'Open the board').click();
    await expect(organizationSwitcher(page, 'Demo Labs')).toBeVisible();
    expect(api.state.links.has(token)).toBe(true);
  });

  test('says so when the link ends before the click', async ({ page }) => {
    const token = aLinkToken();
    const api = await aFakeApi(page, {
      ...{ signedIn: true, links: new Map([[token, invitation]]) },
    });
    await page.goto(`/join#${token}`);
    await expect(button(page, 'Join')).toBeVisible();
    api.state.links.delete(token);
    await button(page, 'Join').click();
    await expect(
      page.getByRole('heading', { name: 'This invite link can’t be used' }),
    ).toBeVisible();
  });
});
