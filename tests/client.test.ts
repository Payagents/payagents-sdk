import { describe, it, expect, vi } from 'vitest';
import { PayAgents, PayAgentsError } from '../src';

function mockFetch(responder: (url: string, init: RequestInit) => Response) {
  return vi.fn((url: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(responder(String(url), init ?? {})),
  ) as unknown as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('PayAgents.pay()', () => {
  it('posts the correct body and maps the snake_case response', async () => {
    let captured: { url: string; init: RequestInit } | undefined;
    const fetchImpl = mockFetch((url, init) => {
      captured = { url, init };
      return jsonResponse({
        txId: 'tx_123',
        status: 'settled',
        rail: 'x402',
        amount: 0.01,
        proof: 'proof_abc',
        response: { data: 'hello' },
        balance_after: 4.99,
        failover_occurred: false,
      });
    });

    const client = new PayAgents({
      apiKey: 'sk_test',
      baseUrl: 'https://api.test',
      fetch: fetchImpl,
    });

    const result = await client.pay('https://weather.example/api', {
      maxAmount: '0.01 USD',
      payload: { city: 'SF' },
    });

    // Request shape
    expect(captured?.url).toBe('https://api.test/v1/pay');
    expect(captured?.init.method).toBe('POST');
    const headers = captured?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer sk_test');
    expect(headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(captured?.init.body as string)).toEqual({
      endpoint: 'https://weather.example/api',
      maxAmount: '0.01 USD',
      payload: { city: 'SF' },
    });

    // Mapped response (camelCase)
    expect(result).toEqual({
      txId: 'tx_123',
      status: 'settled',
      settled: true,
      rail: 'x402',
      amount: 0.01,
      proof: 'proof_abc',
      response: { data: 'hello' },
      balanceAfter: 4.99,
      failoverOccurred: false,
    });
  });

  it('surfaces requires_approval (202) as not settled, no proof', async () => {
    const fetchImpl = mockFetch(() =>
      jsonResponse({ txId: 'tx_appr', status: 'requires_approval' }, 202),
    );
    const client = new PayAgents({ apiKey: 'sk', baseUrl: 'https://api.test', fetch: fetchImpl });

    const res = await client.pay('https://x.example', { maxAmount: '0.01 USD' });

    expect(res.status).toBe('requires_approval');
    expect(res.settled).toBe(false);
    expect(res.proof).toBeUndefined();
    expect(res.rail).toBeUndefined();
  });

  it('passes a forced rail through to the request body', async () => {
    let body: Record<string, unknown> = {};
    const fetchImpl = mockFetch((_url, init) => {
      body = JSON.parse(init.body as string);
      return jsonResponse({
        txId: 't',
        status: 'completed',
        rail: 'l402',
        amount: 0.005,
        proof: 'p',
        response: null,
        balance_after: 1,
        failover_occurred: true,
      });
    });

    const client = new PayAgents({
      apiKey: 'sk',
      baseUrl: 'https://api.test',
      fetch: fetchImpl,
    });

    const res = await client.pay('https://x.example', {
      maxAmount: '0.01 USD',
      rail: 'l402',
    });

    expect(body.rail).toBe('l402');
    expect(res.rail).toBe('l402');
    expect(res.failoverOccurred).toBe(true);
  });

  it('throws a typed PayAgentsError on a backend error', async () => {
    const fetchImpl = mockFetch(() =>
      jsonResponse(
        { code: 'insufficient_balance', message: 'Not enough balance' },
        402,
      ),
    );

    const client = new PayAgents({
      apiKey: 'sk',
      baseUrl: 'https://api.test',
      fetch: fetchImpl,
    });

    await expect(
      client.pay('https://x.example', { maxAmount: '0.01 USD' }),
    ).rejects.toMatchObject({
      name: 'PayAgentsError',
      code: 'insufficient_balance',
      status: 402,
    });

    // And it is a PayAgentsError instance with the body attached.
    try {
      await client.pay('https://x.example', { maxAmount: '0.01 USD' });
    } catch (err) {
      expect(err).toBeInstanceOf(PayAgentsError);
      expect((err as PayAgentsError).body).toMatchObject({
        message: 'Not enough balance',
      });
    }
  });

  it('throws a typed PayAgentsError when constructed without options or apiKey', () => {
    // @ts-ignore
    expect(() => new PayAgents()).toThrowError(PayAgentsError);
    // @ts-ignore
    expect(() => new PayAgents({})).toThrowError(PayAgentsError);
    // @ts-ignore
    expect(() => new PayAgents({ apiKey: '' })).toThrowError(PayAgentsError);
  });
});
