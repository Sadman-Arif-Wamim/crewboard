import type { CrewboardClient, paths } from '@crewboard/sdk';
import { queryOptions } from '@tanstack/react-query';

type JsonOf<T> = T extends { content: { 'application/json': infer Body } } ? Body : never;

export type Me = JsonOf<paths['/v1/me']['get']['responses'][200]>;
type SignUpBody = NonNullable<
  paths['/v1/auth/sign-up']['post']['requestBody']
>['content']['application/json'];
type SignInBody = NonNullable<
  paths['/v1/auth/sign-in']['post']['requestBody']
>['content']['application/json'];
export type RegistrationCredential = SignUpBody['credential'];
export type AuthenticationCredential = SignInBody['credential'];

export interface CeremonyOptions {
  readonly challengeId: string;
  readonly publicKey: Readonly<Record<string, unknown>>;
}

export type MeResult =
  { readonly kind: 'signed-in'; readonly me: Me } | { readonly kind: 'signed-out' };

/** An answer the board expects and explains to the person, by HTTP status. */
export type Refusal = { readonly kind: 'refused'; readonly status: number };
export type Answer<T> = { readonly kind: 'ok'; readonly value: T } | Refusal;

/** A response the board has no explanation for: a bug or an outage, not a person's mistake. */
export class UnexpectedResponseError extends Error {
  readonly status: number;

  constructor(operation: string, status: number) {
    super(`${operation} answered ${String(status)}.`);
    this.name = 'UnexpectedResponseError';
    this.status = status;
  }
}

function answer<T>(
  operation: string,
  result: { readonly data?: T; readonly response: Response },
  expected: readonly number[],
): Answer<T> {
  if (result.data !== undefined) {
    return { kind: 'ok', value: result.data };
  }
  if (expected.includes(result.response.status)) {
    return { kind: 'refused', status: result.response.status };
  }
  throw new UnexpectedResponseError(operation, result.response.status);
}

function ceremonyOptions(body: {
  readonly challenge_id: string;
  readonly public_key: Readonly<Record<string, unknown>>;
}): CeremonyOptions {
  return { challengeId: body.challenge_id, publicKey: body.public_key };
}

/** The calls the board makes. Every one goes through the generated SDK. */
export function createApi(client: CrewboardClient) {
  return {
    async me(): Promise<MeResult> {
      const result = await client.GET('/v1/me');
      if (result.data !== undefined) {
        return { kind: 'signed-in', me: result.data };
      }
      if (result.response.status === 401) {
        return { kind: 'signed-out' };
      }
      throw new UnexpectedResponseError('GET /v1/me', result.response.status);
    },

    async signUpOptions(displayName: string): Promise<Answer<CeremonyOptions>> {
      const result = await client.POST('/v1/auth/sign-up/options', {
        body: { display_name: displayName },
      });
      const options = answer('Starting a sign-up', result, [422]);
      return options.kind === 'ok'
        ? { kind: 'ok', value: ceremonyOptions(options.value) }
        : options;
    },

    async signUp(input: {
      readonly challengeId: string;
      readonly credential: RegistrationCredential;
      readonly organizationName: string | undefined;
    }): Promise<Answer<unknown>> {
      const result = await client.POST('/v1/auth/sign-up', {
        body: {
          challenge_id: input.challengeId,
          credential: input.credential,
          ...(input.organizationName === undefined
            ? {}
            : { organization_name: input.organizationName }),
        },
      });
      return answer('Completing a sign-up', result, [400, 409, 422]);
    },

    async signInOptions(): Promise<CeremonyOptions> {
      const result = await client.POST('/v1/auth/sign-in/options');
      const options = answer('Starting a sign-in', result, []);
      if (options.kind === 'refused') {
        throw new UnexpectedResponseError('Starting a sign-in', options.status);
      }
      return ceremonyOptions(options.value);
    },

    async signIn(input: {
      readonly challengeId: string;
      readonly credential: AuthenticationCredential;
    }): Promise<Answer<unknown>> {
      const result = await client.POST('/v1/auth/sign-in', {
        body: { challenge_id: input.challengeId, credential: input.credential },
      });
      return answer('Completing a sign-in', result, [400, 401]);
    },

    /** Signing out is a write, so it names an organization the person belongs to. */
    async signOut(organizationId: string): Promise<void> {
      const result = await client.POST('/v1/auth/sign-out', {
        params: {
          header: {
            'idempotency-key': globalThis.crypto.randomUUID(),
            'crewboard-org-id': organizationId,
          },
        },
      });
      // A session that already ended is as signed out as it gets.
      if (!result.response.ok && result.response.status !== 401) {
        throw new UnexpectedResponseError('Signing out', result.response.status);
      }
    },
  };
}

export type Api = ReturnType<typeof createApi>;

export const meQueryKey = ['me'] as const;

/** Who is signed in. Kept for a minute, so moving between pages does not ask every time. */
export function meQuery(api: Api) {
  return queryOptions({ queryKey: meQueryKey, queryFn: () => api.me(), staleTime: 60_000 });
}
