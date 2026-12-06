import { describe, expect, it } from 'vitest';
import { requestLogFields, responseLogFields } from './log-serializers.ts';

describe('requestLogFields', () => {
  it('keeps the method and path and drops the query string and fragment', () => {
    expect(requestLogFields({ method: 'POST', url: '/tickets?token=example-token#top' })).toEqual({
      method: 'POST',
      path: '/tickets',
    });
    expect(requestLogFields({ method: 'GET', url: '/tickets#top' })).toEqual({
      method: 'GET',
      path: '/tickets',
    });
  });

  it('records nothing else about the request, whatever it carries', () => {
    const request = {
      method: 'GET',
      url: '/readyz',
      headers: { 'user-agent': 'example-agent/1.0' },
      ip: '192.0.2.10',
      socket: { remoteAddress: '192.0.2.10', remotePort: 51_000 },
    };
    expect(requestLogFields(request)).toEqual({ method: 'GET', path: '/readyz' });
  });

  it('falls back to the root path when the URL is missing', () => {
    expect(requestLogFields({ method: 'GET' })).toEqual({ method: 'GET', path: '/' });
  });

  it('leaves out a missing method rather than logging it as undefined', () => {
    expect(requestLogFields({ url: '/readyz' })).toStrictEqual({ path: '/readyz' });
  });
});

describe('responseLogFields', () => {
  it('records only the status code', () => {
    expect(responseLogFields({ statusCode: 503 })).toEqual({ statusCode: 503 });
  });
});
