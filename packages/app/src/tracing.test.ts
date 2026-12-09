import { err, ok } from '@crewboard/kernel';
import { describe, expect, it } from 'vitest';
import { createRecordingTracer } from './testing.ts';
import { inUseCaseSpan } from './tracing.ts';

describe('inUseCaseSpan', () => {
  it('runs the use case in a span named after its command and returns its outcome', async () => {
    const tracer = createRecordingTracer();

    const outcome = await inUseCaseSpan(tracer, 'createTicket', () => Promise.resolve(ok(42)));

    expect(outcome).toEqual(ok(42));
    expect(tracer.spans).toEqual([
      { name: 'app.createTicket', attributes: {}, exception: undefined, failed: false },
    ]);
  });

  it('records the code of an expected failure without failing the span', async () => {
    const tracer = createRecordingTracer();
    const refused = err({ code: 'TicketNotReady', message: 'Its blockers are not done.' });

    const outcome = await inUseCaseSpan(tracer, 'startTicket', () => Promise.resolve(refused));

    expect(outcome).toBe(refused);
    expect(tracer.spans).toEqual([
      {
        name: 'app.startTicket',
        attributes: { 'crewboard.error.code': 'TicketNotReady' },
        exception: undefined,
        failed: false,
      },
    ]);
  });

  it('fails the span on an exception and rethrows it', async () => {
    const tracer = createRecordingTracer();
    const fault = new Error('The database is unreachable.');

    await expect(inUseCaseSpan(tracer, 'startTicket', () => Promise.reject(fault))).rejects.toBe(
      fault,
    );

    expect(tracer.spans).toEqual([
      { name: 'app.startTicket', attributes: {}, exception: fault, failed: true },
    ]);
  });

  it.each([
    ['a value that is not a result', { code: 'NotAResult' }],
    ['nothing', undefined],
    ['null', null],
    ['a success', ok({ code: 'NotAFailure' })],
    ['a failure flag without an error', { ok: false }],
    ['a failure whose error is not an object', err('no code')],
    ['a failure whose error has no code', err({ message: 'No code.' })],
    ['a failure whose error is null', err(null)],
    ['a failure whose code is not a string', err({ code: 7 })],
  ])('records no error code for %s', async (_description, outcome) => {
    const tracer = createRecordingTracer();

    await inUseCaseSpan(tracer, 'example', () => Promise.resolve(outcome));

    expect(tracer.spans[0]?.attributes).toStrictEqual({});
  });
});
