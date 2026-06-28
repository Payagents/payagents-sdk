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

async function buildApp(fetchImpl: typeof fetch) {
  const pa = server(fetchImpl);
  const app = Fastify();
  app.post(
    '/tool',
    { preHandler: pa.charge({ price: '0.002 USD' }).fastify() },
    async (request) => {
      const ctx = (request as { payagents?: PaymentContext }).payagents;
      return { ok: true, paidBy: ctx };
    },
  );
  await app.ready();
  return app;
}

describe('fastify adapter', () => {
  it('replies 402 with rail headers/body on challenge', async () => {
    const app = await buildApp(makeFetch(() => jsonResponse(challenge)));

    const res = await app.inject({ method: 'POST', url: '/tool' });

    expect(res.statusCode).toBe(402);
    expect(res.headers['www-authenticate']).toContain('macaroon="MAC"');
    expect(res.headers['x-payment-charge-id']).toBe('chg_1');
    expect(res.json().charge_id).toBe('chg_1');

    await app.close();
  });

  it('lets the route run and sets request.payagents on proceed', async () => {
    const app = await buildApp(
      makeFetch((url) =>
        url.endsWith('/verify')
          ? jsonResponse({
              status: 'settled',
              transaction_id: 'txn_ok',
              amount_usd: 0.002,
            })
          : jsonResponse(challenge),
      ),
    );

    const res = await app.inject({
      method: 'POST',
      url: '/tool',
      headers: { authorization: 'L402 MAC:PRE' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      paidBy: { transactionId: 'txn_ok', amountUsd: 0.002, rail: 'l402' },
    });

    await app.close();
  });

  it('replies with the reject status on a terminal error', async () => {
    const app = await buildApp(
      makeFetch((url) =>
        url.endsWith('/verify')
          ? jsonResponse({ code: 'expired', message: 'gone' }, 410)
          : jsonResponse(challenge),
      ),
    );

    const res = await app.inject({
      method: 'POST',
      url: '/tool',
      headers: { authorization: 'L402 MAC:PRE' },
    });

    expect(res.statusCode).toBe(410);

    await app.close();
  });
});
