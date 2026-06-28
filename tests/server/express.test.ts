import { describe, it, expect, vi } from 'vitest';
import { PayAgentsServer } from '../../src';
import type { ChargeChallenge } from '../../src';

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

/** Minimal Express-style res mock. */
function mockRes() {
  const res = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    set(h: Record<string, string>) {
      Object.assign(this.headers, h);
      return this;
    },
    json(b: unknown) {
      this.body = b;
      return this;
    },
    send(b?: unknown) {
      this.body = b;
      return this;
    },
  };
  return res;
}

function server(fetchImpl: typeof fetch) {
  return new PayAgentsServer({
    apiKey: 'sk',
    baseUrl: 'https://api.test',
    fetch: fetchImpl,
  });
}

describe('express adapter', () => {
  it('sends a 402 with rail headers/body when challenge', async () => {
    const fetchImpl = makeFetch(() => jsonResponse(challenge));
    const mw = server(fetchImpl).charge({ price: '0.002 USD' }).express();

    const req = { headers: {}, method: 'POST' } as any;
    const res = mockRes();
    const next = vi.fn();

    await mw(req, res as any, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(402);
    expect(res.headers['WWW-Authenticate']).toContain('macaroon="MAC"');
    expect(res.headers['X-Payment-Charge-Id']).toBe('chg_1');
    expect((res.body as Record<string, unknown>).charge_id).toBe('chg_1');
  });

  it('calls next() and sets req.payagents when proceed', async () => {
    const fetchImpl = makeFetch((url) => {
      if (url.endsWith('/verify')) {
        return jsonResponse({
          status: 'settled',
          transaction_id: 'txn_ok',
          amount_usd: 0.002,
        });
      }
      return jsonResponse(challenge);
    });
    const mw = server(fetchImpl).charge({ price: '0.002 USD' }).express();

    const req = {
      headers: { authorization: 'L402 MAC:PRE' },
      method: 'POST',
    } as any;
    const res = mockRes();
    const next = vi.fn();

    await mw(req, res as any, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith();
    expect(req.payagents).toEqual({
      transactionId: 'txn_ok',
      amountUsd: 0.002,
      rail: 'l402',
    });
  });

  it('sends the error status when reject', async () => {
    const fetchImpl = makeFetch((url) => {
      if (url.endsWith('/verify')) {
        return jsonResponse({ code: 'expired', message: 'gone' }, 410);
      }
      return jsonResponse(challenge);
    });
    const mw = server(fetchImpl).charge({ price: '0.002 USD' }).express();

    const req = {
      headers: { authorization: 'L402 MAC:PRE' },
      method: 'POST',
    } as any;
    const res = mockRes();
    const next = vi.fn();

    await mw(req, res as any, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(410);
  });
});
