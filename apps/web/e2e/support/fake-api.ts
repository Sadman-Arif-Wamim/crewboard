import { randomBytes } from 'node:crypto';
import type { Page, Request, Route } from '@playwright/test';

// Answers the board's API requests inside the browser, following the server's contract
// (packages/sdk/openapi.json), so the browser tests need no database. Signatures are not
// checked: the server's own tests and the real end-to-end run cover verification.

export interface FakePerson {
  readonly id: string;
  readonly display_name: string;
}

export interface FakeOrganization {
  readonly id: string;
  readonly name: string;
  readonly role: 'owner' | 'admin' | 'member';
}

export interface FakeProject {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly seed: string | null;
  readonly created_at: string;
  repository_status: 'setting_up' | 'ready';
}

export interface FakeSeed {
  readonly name: string;
  readonly title: string;
  readonly description: string;
}

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
}

interface FakeState {
  person: FakePerson;
  organizations: readonly FakeOrganization[];
  signedIn: boolean;
  /** Credential IDs (base64url) the fake server accepts at sign-in. */
  readonly knownCredentials: Set<string>;
  /** Makes every sign-up completion answer 409 PasskeyAlreadyRegistered. */
  passkeyAlreadyRegistered: boolean;
  /** The projects of every organization the person belongs to, in creation order. */
  projects: FakeProject[];
  readonly seeds: readonly FakeSeed[];
}

export interface FakeApi {
  readonly state: FakeState;
  readonly requests: RecordedRequest[];
  /** The body of the last sign-up completion, as the board sent it. */
  lastSignUp: Readonly<Record<string, unknown>> | undefined;
  /** Each project creation as the board sent it: its body and its Idempotency-Key. */
  readonly projectCreations: { readonly body: unknown; readonly idempotencyKey: string }[];
  /** The answers already given, by Idempotency-Key, replayed as the server does. */
  readonly answered: Map<string, ReturnType<typeof json>>;
}

export const exampleSeeds: readonly FakeSeed[] = [
  {
    name: 'node-starter',
    title: 'Node.js starter',
    description: 'A small Node.js project with tests and no dependencies.',
  },
];

let projectCount = 0;

/** A project, setting up its repository unless told otherwise. */
export function aFakeProject(overrides: Partial<FakeProject> = {}): FakeProject {
  projectCount += 1;
  return {
    id: `0193a000-0000-7000-8000-${String(projectCount).padStart(12, '0')}`,
    key: `P${String(projectCount)}`,
    name: `Example project ${String(projectCount)}`,
    seed: null,
    created_at: '2027-01-15T08:00:00.000Z',
    repository_status: 'setting_up',
    ...overrides,
  };
}

const examplePerson: FakePerson = { id: 'user-example-1', display_name: 'Ada Example' };
const exampleOrganization: FakeOrganization = {
  id: 'org-example-1',
  name: 'Example Org',
  role: 'owner',
};

function challenge(): string {
  return randomBytes(32).toString('base64url');
}

function problem(status: number, code: string, detail: string) {
  return {
    status,
    contentType: 'application/problem+json',
    body: JSON.stringify({
      type: 'about:blank',
      title: code,
      status,
      detail,
      request_id: 'example-request',
      code,
    }),
  };
}

function json(status: number, body: unknown) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

function bodyOf(request: Request): Readonly<Record<string, unknown>> {
  const parsed: unknown = request.postDataJSON();
  // Safe: the board always sends JSON objects, and a test would fail on anything else anyway.
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

function credentialIdOf(body: Readonly<Record<string, unknown>>): string | undefined {
  const credential = body['credential'];
  if (typeof credential !== 'object' || credential === null || !('id' in credential)) {
    return undefined;
  }
  return typeof credential.id === 'string' ? credential.id : undefined;
}

function textOf(body: Readonly<Record<string, unknown>>, field: string): string | undefined {
  const value = body[field];
  return typeof value === 'string' ? value.trim() : undefined;
}

const projectsPath = /^\/v1\/orgs\/([^/]+)\/projects$/;

function createProject(api: FakeApi, request: Request): ReturnType<typeof json> {
  const body = bodyOf(request);
  const name = textOf(body, 'name') ?? '';
  const key = (textOf(body, 'key') ?? '').toUpperCase();
  const seed = body['seed'];
  if (name === '') {
    return problem(422, 'InvalidName', 'The project name must be 1 to 200 characters.');
  }
  if (!/^[A-Z][A-Z0-9]{1,9}$/.test(key)) {
    return problem(422, 'InvalidProjectKey', 'The project key must be 2 to 10 letters and digits.');
  }
  if (api.state.projects.some((project) => project.key === key)) {
    return problem(
      409,
      'ProjectKeyTaken',
      'This organization already has a project with that key.',
    );
  }
  if (seed !== undefined && !api.state.seeds.some((known) => known.name === seed)) {
    return problem(422, 'UnknownSeed', 'There is no such seed.');
  }
  const project = aFakeProject({ name, key, seed: typeof seed === 'string' ? seed : null });
  api.state.projects.push(project);
  return json(201, project);
}

function answer(api: FakeApi, request: Request): ReturnType<typeof json> {
  const { state } = api;
  const path = new URL(request.url()).pathname;
  const route = `${request.method()} ${path}`;
  const organizationId = projectsPath.exec(path)?.[1];
  if (organizationId !== undefined) {
    if (!state.signedIn) {
      return problem(401, 'Unauthenticated', 'Nobody is signed in.');
    }
    if (!state.organizations.some((organization) => organization.id === organizationId)) {
      return problem(403, 'NotAMember', 'The person is not a member of this organization.');
    }
    if (request.method() === 'GET') {
      return json(200, { items: state.projects, next_cursor: null });
    }
    const idempotencyKey = request.headers()['idempotency-key'] ?? '';
    api.projectCreations.push({ body: bodyOf(request), idempotencyKey });
    const replay = api.answered.get(idempotencyKey);
    if (replay !== undefined) {
      return replay;
    }
    const created = createProject(api, request);
    api.answered.set(idempotencyKey, created);
    return created;
  }
  switch (route) {
    case 'GET /v1/seeds':
      return state.signedIn
        ? json(200, { items: state.seeds })
        : problem(401, 'Unauthenticated', 'Nobody is signed in.');

    case 'GET /v1/me':
      return state.signedIn
        ? json(200, { user: state.person, organizations: state.organizations })
        : problem(401, 'Unauthenticated', 'Nobody is signed in.');

    case 'POST /v1/auth/sign-up/options': {
      const displayName = textOf(bodyOf(request), 'display_name') ?? '';
      if (displayName === '') {
        return problem(422, 'InvalidName', 'The display name must be 1 to 200 characters.');
      }
      state.person = { ...state.person, display_name: displayName };
      return json(200, {
        challenge_id: 'challenge-sign-up',
        public_key: {
          rp: { id: 'localhost', name: 'crewboard' },
          user: {
            id: randomBytes(16).toString('base64url'),
            name: displayName,
            displayName,
          },
          challenge: challenge(),
          pubKeyCredParams: [
            { type: 'public-key', alg: -8 },
            { type: 'public-key', alg: -7 },
            { type: 'public-key', alg: -257 },
          ],
          timeout: 60_000,
          attestation: 'none',
          excludeCredentials: [],
          authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
          extensions: { credProps: true },
        },
      });
    }

    case 'POST /v1/auth/sign-up': {
      if (state.passkeyAlreadyRegistered) {
        return problem(409, 'PasskeyAlreadyRegistered', 'The passkey is already registered.');
      }
      const body = bodyOf(request);
      api.lastSignUp = body;
      const credentialId = credentialIdOf(body);
      if (credentialId !== undefined) {
        state.knownCredentials.add(credentialId);
      }
      const organization = {
        ...exampleOrganization,
        name: textOf(body, 'organization_name') ?? state.person.display_name,
      };
      state.organizations = [organization];
      state.signedIn = true;
      return json(201, { user: state.person, organization });
    }

    case 'POST /v1/auth/sign-in/options':
      return json(200, {
        challenge_id: 'challenge-sign-in',
        public_key: {
          challenge: challenge(),
          rpId: 'localhost',
          timeout: 60_000,
          userVerification: 'required',
          allowCredentials: [],
        },
      });

    case 'POST /v1/auth/sign-in': {
      const credentialId = credentialIdOf(bodyOf(request));
      if (credentialId === undefined || !state.knownCredentials.has(credentialId)) {
        return problem(401, 'SignInFailed', 'Signing in with this passkey failed.');
      }
      state.signedIn = true;
      return json(200, { user: state.person });
    }

    case 'POST /v1/auth/sign-out': {
      const organizationId = request.headers()['crewboard-org-id'];
      if (!state.organizations.some((organization) => organization.id === organizationId)) {
        return problem(403, 'NotAMember', 'The person is not a member of this organization.');
      }
      state.signedIn = false;
      return { status: 204, contentType: 'application/json', body: '' };
    }

    default:
      return problem(404, 'NotFound', `No route matches ${route}.`);
  }
}

/** Installs the fake API on the page. By default nobody is signed in and nothing is registered. */
export async function aFakeApi(
  page: Page,
  overrides: Partial<Omit<FakeState, 'knownCredentials'>> = {},
): Promise<FakeApi> {
  const api: FakeApi = {
    state: {
      person: examplePerson,
      organizations: [exampleOrganization],
      signedIn: false,
      knownCredentials: new Set(),
      passkeyAlreadyRegistered: false,
      projects: [],
      seeds: exampleSeeds,
      ...overrides,
    },
    requests: [],
    lastSignUp: undefined,
    projectCreations: [],
    answered: new Map(),
  };
  await page.route(
    (url) => url.pathname.startsWith('/v1/'),
    async (route: Route) => {
      const request = route.request();
      api.requests.push({
        method: request.method(),
        path: new URL(request.url()).pathname,
        headers: request.headers(),
      });
      await route.fulfill(answer(api, request));
    },
  );
  return api;
}

export const exampleOrganizations = {
  example: exampleOrganization,
  demo: { id: 'org-demo-2', name: 'Demo Labs', role: 'member' },
} as const satisfies Record<string, FakeOrganization>;
