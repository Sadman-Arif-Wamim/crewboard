import { describe, expect, it, vi } from 'vitest';
import { quietMs, watchMembership } from './membership.ts';

const refused = (status: number, code: string) =>
  new Response(JSON.stringify({ code }), { status });

function watched(...answers: Response[]) {
  const onStale = vi.fn();
  let now = 1_000;
  const send = watchMembership(
    () => Promise.resolve(answers.shift() ?? new Response(null, { status: 204 })),
    onStale,
    () => now,
  );
  return {
    onStale,
    call: () => send(new Request('http://localhost/v1/me')),
    wait: (ms: number) => {
      now += ms;
    },
  };
}

describe('watchMembership', () => {
  it.each(['NotAMember', 'AdminRequired'])(
    'acts on %s, and leaves the answer whole',
    async (code) => {
      const { onStale, call } = watched(refused(403, code));
      expect(await (await call()).json()).toEqual({ code });
      expect(onStale).toHaveBeenCalledTimes(1);
    },
  );

  it('leaves every other answer alone', async () => {
    const { onStale, call } = watched(
      refused(403, 'OriginNotAllowed'),
      refused(401, 'Unauthenticated'),
      new Response('not JSON', { status: 403 }),
      new Response('null', { status: 403 }),
    );
    for (let n = 0; n < 5; n += 1) {
      await call();
    }
    expect(onStale).not.toHaveBeenCalled();
  });

  it('acts once for the refusals of one page, and again later', async () => {
    const answers = Array.from({ length: 3 }, () => refused(403, 'NotAMember'));
    const { onStale, call, wait } = watched(...answers);
    await call();
    await call();
    expect(onStale).toHaveBeenCalledTimes(1);
    wait(quietMs);
    await call();
    expect(onStale).toHaveBeenCalledTimes(2);
  });
});
