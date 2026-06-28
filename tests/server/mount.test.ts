import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { PayAgentsServer } from '../../src';
import type { ChargeChallenge, PaymentContext } from '../../src';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const challenge: ChargeChallenge = {
  charge_id: 'chg_1',
  amount_usd: 0.002,
  rails: ['l402', 'x402'],
  challenge: {
    l402: { macaroon: 'MAC', invoice: 'lnbc1' },
    x402: {
      pay_to: '0xRecipient',
      asset: '0xUSDC',
      network: 'base',
      scheme: 'exact',
      max_amount_required: '2000',
      x402Version: 1,
    },
  },
  expires_at: '2099-01-01T00:00:00Z',
  advertise: {
    status: 402,
    headers: {
      'X-Payment-Charge-Id': 'chg_1',
      'WWW-Authenticate': 'L402 macaroon="MAC", invoice="lnbc1"',
    },
    body: { error: 'payment_required', charge_id: 'chg_1' },
  },
};

function makeFetch(handler: (url: string) => Response) {
  return vi.fn((url: string | URL | Request) =>
    Promise.resolve(handler(String(url))),
  ) as unknown as typeof fetch;
}

function server(fetchImpl: typeof fetch) {
  return new PayAgentsServer({
    apiKey: 'sk',
    baseUrl: 'https://api.test',
    fetch: fetchImpl,
  });
}

describe('mount() — Express wiring', () => {
  it('registers each manifest entry as app[method](path, gate, handler)', () => {
    const calls: Array<{ method: string; path: string; handlers: unknown[] }> = [];
    // Express-ish recording app (no addHook → detected as Express).
    const app: Record<string, unknown> = {};
    for (const m of ['get', 'post', 'put', 'delete']) {
      app[m] = (path: string, ...handlers: unknown[]) => {
        calls.push({ method: m, path, handlers });
      };
    }

    const reportHandler = () => {};
    const toolHandler = () => {};
    server(makeFetch(() => jsonResponse(challenge))).mount(app, {
      'GET /api/report': { price: '0.002 USD', handler: reportHandler },
      'POST /tool': { price: '0.01 USD', handler: toolHandler },
    });

    expect(calls).toHaveLength(2);
    const report = calls.find((c) => c.path === '/api/report')!;
    expect(report.method).toBe('get');
    expect(report.handlers).toHaveLength(2); // [gate, handler]
    expect(typeof report.handlers[0]).toBe('function'); // gate middleware
    expect(report.handlers[1]).toBe(reportHandler);

    const tool = calls.find((c) => c.path === '/tool')!;
    expect(tool.method).toBe('post');
    expect(tool.handlers[1]).toBe(toolHandler);
  });

  it('rejects a malformed route key', () => {
    const app = { get: () => {} };
    expect(() =>
      server(makeFetch(() => jsonResponse(challenge))).mount(app, {
        'not-a-route': { price: '0.002 USD', handler: () => {} },
      }),
    ).toThrow(/expected "METHOD \/path"/);
  });
});

describe('mount() — Fastify end-to-end', () => {
  it('gates the mounted route: 402 unpaid, runs handler when paid', async () => {
    const fetchImpl = makeFetch((url) =>
      url.endsWith('/verify')
        ? jsonResponse({
            status: 'settled',
            transaction_id: 'txn_ok',
            amount_usd: 0.002,
          })
        : jsonResponse(challenge),
    );

    const app = Fastify();
    server(fetchImpl).mount(app, {
      'POST /tool': {
        price: '0.002 USD',
        handler: async (request: { payagents?: PaymentContext }) => ({
          ok: true,
          paidBy: request.payagents,
        }),
      },
    });
    await app.ready();

    const unpaid = await app.inject({ method: 'POST', url: '/tool' });
    expect(unpaid.statusCode).toBe(402);
    expect(unpaid.headers['x-payment-charge-id']).toBe('chg_1');

    const paid = await app.inject({
      method: 'POST',
      url: '/tool',
      headers: { authorization: 'L402 MAC:PRE' },
    });
    expect(paid.statusCode).toBe(200);
    expect(paid.json()).toEqual({
      ok: true,
      paidBy: { transactionId: 'txn_ok', amountUsd: 0.002, rail: 'l402' },
    });

    await app.close();
  });
});
