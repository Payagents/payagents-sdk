import { describe, it, expect, vi } from 'vitest';
import { PayAgentsServer, decodeXPayment } from '../../src';
import type { ChargeChallenge, VerifyResult } from '../../src';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface Call {
  url: string;
  body: Record<string, unknown>;
}

/**
 * Build a fetch mock that routes /v1/charge/challenge and /v1/charge/verify
 * to provided responders, recording each call.
 */
function makeFetch(responders: {
  challenge?: (body: Record<string, unknown>) => Response;
  verify?: (body: Record<string, unknown>) => Response;
}) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(
    (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const body = init?.body
        ? (JSON.parse(init.body as string) as Record<string, unknown>)
        : {};
      calls.push({ url: u, body });
      if (u.endsWith('/v1/charge/challenge')) {
        return Promise.resolve(
          responders.challenge?.(body) ?? jsonResponse({}, 500),
        );
      }
      if (u.endsWith('/v1/charge/verify')) {
        return Promise.resolve(
          responders.verify?.(body) ?? jsonResponse({}, 500),
        );
      }
      return Promise.resolve(jsonResponse({ error: 'unexpected' }, 500));
    },
  ) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const ACCEPTS = [
  {
    scheme: 'exact',
    network: 'eip155:8453',
    amount: '2000',
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    payTo: '0xRecipient',
    maxTimeoutSeconds: 60,
    extra: { name: 'USD Coin', version: '2' },
  },
];

const ADVERTISE = {
  status: 402,
  headers: {
    'X-Payment-Charge-Id': 'chg_1',
    'WWW-Authenticate': 'L402 macaroon="MAC123", invoice="lnbc1..."',
    'Payment-Required': Buffer.from(JSON.stringify({ x402Version: 2, accepts: ACCEPTS })).toString('base64'),
  },
  body: {
    error: 'payment_required',
    charge_id: 'chg_1',
    amount_usd: 0.002,
    rails: ['l402', 'x402'],
    expires_at: '2099-01-01T00:00:00Z',
    x402Version: 2,
    accepts: ACCEPTS,
    l402: { macaroon: 'MAC123', invoice: 'lnbc1...', amount_sats: 4, payment_hash: 'h' },
  },
};

const bothRailsChallenge: ChargeChallenge = {
  charge_id: 'chg_1',
  amount_usd: 0.002,
  rails: ['l402', 'x402'],
  challenge: {
    l402: { macaroon: 'MAC123', invoice: 'lnbc1...' },
    x402: {
      pay_to: '0xRecipient',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      network: 'eip155:8453',
      scheme: 'exact',
      max_amount_required: '2000',
      x402_version: 2,
      max_timeout_seconds: 60,
      extra: { name: 'USD Coin', version: '2' },
      accepts: ACCEPTS,
    },
  },
  expires_at: '2099-01-01T00:00:00Z',
  advertise: ADVERTISE,
};

/** A spec-shaped decoded X-PAYMENT object with a wallet-generated nonce. */
const x402Payment = {
  x402Version: 1,
  scheme: 'exact',
  network: 'base',
  payload: {
    signature: '0xsig',
    authorization: {
      from: '0xPayer',
      to: '0xRecipient',
      value: '2000',
      validAfter: '0',
      validBefore: '99999999999',
      nonce: '0xWalletGeneratedNonce',
    },
  },
};

function encodeXPayment(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64');
}

function server(fetchImpl: typeof fetch) {
  return new PayAgentsServer({
    apiKey: 'sk',
    baseUrl: 'https://api.test',
    fetch: fetchImpl,
  });
}

describe('ChargeHandler.handle()', () => {
  it('no proof → calls challenge and relays the backend advertise block verbatim', async () => {
    const { fetchImpl, calls } = makeFetch({
      challenge: () => jsonResponse(bothRailsChallenge),
    });
    const pa = server(fetchImpl);

    const decision = await pa
      .charge({ price: '0.002 USD' })
      .handle({ headers: {}, method: 'POST' });

    expect(calls).toHaveLength(1);
    const challengeCall = calls[0]!;
    expect(challengeCall.url).toBe('https://api.test/v1/charge/challenge');
    expect(challengeCall.body).toMatchObject({
      price: '0.002 USD',
      settlement: 'optimistic',
    });

    expect(decision.action).toBe('challenge');
    if (decision.action !== 'challenge') throw new Error('unreachable');
    // The SDK is a pure relay: headers + body come straight from `advertise`.
    expect(decision.status).toBe(402);
    expect(decision.headers).toEqual(ADVERTISE.headers);
    expect(decision.body).toEqual(ADVERTISE.body);
  });

  it('forwards settlement + rails options to the challenge body', async () => {
    const { fetchImpl, calls } = makeFetch({
      challenge: () => jsonResponse(bothRailsChallenge),
    });
    const pa = server(fetchImpl);

    await pa
      .charge({ price: '0.01 USD', settlement: 'confirmed', rails: ['x402'] })
      .handle({ headers: {}, method: 'POST' });

    expect(calls[0]!.body).toEqual({
      price: '0.01 USD',
      settlement: 'confirmed',
      rails: ['x402'],
    });
  });

  it('x402 proof → verifies with charge_id + full payload (no nonce) and proceeds on settled', async () => {
    const xPayment = encodeXPayment(x402Payment);

    let verifyBody: Record<string, unknown> = {};
    const { fetchImpl } = makeFetch({
      verify: (body) => {
        verifyBody = body;
        const r: VerifyResult = {
          status: 'settled',
          transaction_id: 'txn_paid',
          amount_usd: 0.002,
          balance_after: 10.5,
        };
        return jsonResponse(r);
      },
    });
    const pa = server(fetchImpl);

    const decision = await pa.charge({ price: '0.002 USD' }).handle({
      headers: {
        'x-payment': xPayment,
        // agent echoes the charge_id it received in the 402
        'x-payment-charge-id': 'chg_1',
      },
      method: 'POST',
    });

    // Correlates by charge_id; forwards the entire decoded payload untouched.
    expect(verifyBody.rail).toBe('x402');
    expect(verifyBody).not.toHaveProperty('nonce');
    expect(verifyBody.charge_id).toBe('chg_1');
    expect(verifyBody.payment_payload).toEqual(x402Payment);

    expect(decision.action).toBe('proceed');
    if (decision.action !== 'proceed') throw new Error('unreachable');
    expect(decision.context).toEqual({
      transactionId: 'txn_paid',
      amountUsd: 0.002,
      rail: 'x402',
      chargeId: 'chg_1',
    });
  });

  it('x402 charge_id falls back to a charge_id embedded in the payload', async () => {
    const xPayment = encodeXPayment({ ...x402Payment, charge_id: 'chg_embedded' });

    let verifyBody: Record<string, unknown> = {};
    const { fetchImpl } = makeFetch({
      verify: (body) => {
        verifyBody = body;
        return jsonResponse({ status: 'settled', transaction_id: 't' });
      },
    });
    const pa = server(fetchImpl);

    await pa.charge({ price: '0.002 USD' }).handle({
      headers: { 'x-payment': xPayment }, // no echo header
      method: 'POST',
    });

    expect(verifyBody.charge_id).toBe('chg_embedded');
  });

  it('x402 with no echoed charge_id → omits charge_id (backend correlates by signed fields)', async () => {
    const xPayment = encodeXPayment(x402Payment); // no embedded charge_id

    let verifyBody: Record<string, unknown> = {};
    const { fetchImpl } = makeFetch({
      verify: (body) => {
        verifyBody = body;
        return jsonResponse({ status: 'settled', transaction_id: 't', amount_usd: 0.002 });
      },
    });
    const pa = server(fetchImpl);

    const decision = await pa.charge({ price: '0.002 USD' }).handle({
      headers: { 'x-payment': xPayment }, // no x-payment-charge-id header
      method: 'POST',
    });

    expect(verifyBody.rail).toBe('x402');
    expect(verifyBody).not.toHaveProperty('charge_id');
    expect(verifyBody.payment_payload).toEqual(x402Payment);
    expect(decision.action).toBe('proceed');
  });

  it('x402 verifying (202) → pending, route does not run', async () => {
    const xPayment = encodeXPayment(x402Payment);
    const { fetchImpl } = makeFetch({
      verify: () => jsonResponse({ status: 'verifying' }, 202),
    });
    const pa = server(fetchImpl);

    const decision = await pa.charge({ price: '0.002 USD' }).handle({
      headers: { 'x-payment': xPayment, 'x-payment-charge-id': 'chg_1' },
      method: 'POST',
    });

    expect(decision.action).toBe('pending');
    if (decision.action !== 'pending') throw new Error('unreachable');
    expect(decision.status).toBe(202);
  });

  it('l402 proof → parses macaroon:preimage, verifies, proceeds on credited', async () => {
    let verifyBody: Record<string, unknown> = {};
    const { fetchImpl } = makeFetch({
      verify: (body) => {
        verifyBody = body;
        return jsonResponse({
          status: 'credited',
          transaction_id: 'txn_l402',
          amount_usd: 0.002,
        } satisfies VerifyResult);
      },
    });
    const pa = server(fetchImpl);

    const decision = await pa.charge({ price: '0.002 USD' }).handle({
      headers: { authorization: 'L402 MAC_ABC:PRE_XYZ' },
      method: 'POST',
    });

    expect(verifyBody).toEqual({
      rail: 'l402',
      macaroon: 'MAC_ABC',
      preimage: 'PRE_XYZ',
    });

    expect(decision.action).toBe('proceed');
    if (decision.action !== 'proceed') throw new Error('unreachable');
    expect(decision.context.rail).toBe('l402');
    expect(decision.context.transactionId).toBe('txn_l402');
  });

  it('422 invalid_payment (requirements_mismatch) → re-challenges with the reason', async () => {
    const xPayment = encodeXPayment(x402Payment);

    let challengeCalls = 0;
    const { fetchImpl } = makeFetch({
      verify: () =>
        jsonResponse(
          { status: 'invalid_payment', reason: 'requirements_mismatch' },
          422,
        ),
      challenge: () => {
        challengeCalls += 1;
        return jsonResponse(bothRailsChallenge);
      },
    });
    const pa = server(fetchImpl);

    const decision = await pa.charge({ price: '0.002 USD' }).handle({
      headers: { 'x-payment': xPayment, 'x-payment-charge-id': 'chg_1' },
      method: 'POST',
    });

    expect(decision.action).toBe('challenge');
    expect(challengeCalls).toBe(1);
    if (decision.action !== 'challenge') throw new Error('unreachable');
    expect(decision.body).toMatchObject({
      last_error: { reason: 'requirements_mismatch' },
    });
  });

  it('422 invalid_payment (nonce_replayed) → re-challenges (needs fresh payment)', async () => {
    const xPayment = encodeXPayment(x402Payment);

    let challengeCalls = 0;
    const { fetchImpl } = makeFetch({
      verify: () =>
        jsonResponse({ status: 'invalid_payment', reason: 'nonce_replayed' }, 422),
      challenge: () => {
        challengeCalls += 1;
        return jsonResponse(bothRailsChallenge);
      },
    });
    const pa = server(fetchImpl);

    const decision = await pa.charge({ price: '0.002 USD' }).handle({
      headers: { 'x-payment': xPayment, 'x-payment-charge-id': 'chg_1' },
      method: 'POST',
    });

    expect(decision.action).toBe('challenge');
    expect(challengeCalls).toBe(1);
  });

  it('404 charge_not_found → reject', async () => {
    const { fetchImpl } = makeFetch({
      verify: () =>
        jsonResponse({ status: 'charge_not_found' }, 404),
    });
    const pa = server(fetchImpl);

    const decision = await pa.charge({ price: '0.002 USD' }).handle({
      headers: { authorization: 'L402 MAC:PRE' },
      method: 'POST',
    });

    expect(decision.action).toBe('reject');
    if (decision.action !== 'reject') throw new Error('unreachable');
    expect(decision.status).toBe(404);
  });

  it('410 charge_expired → reject', async () => {
    const { fetchImpl } = makeFetch({
      verify: () => jsonResponse({ status: 'charge_expired' }, 410),
    });
    const pa = server(fetchImpl);

    const decision = await pa.charge({ price: '0.002 USD' }).handle({
      headers: { authorization: 'L402 MAC:PRE' },
      method: 'POST',
    });

    expect(decision.action).toBe('reject');
    if (decision.action !== 'reject') throw new Error('unreachable');
    expect(decision.status).toBe(410);
  });

  it('403 forbidden (ownership) → reject', async () => {
    const { fetchImpl } = makeFetch({
      verify: () => jsonResponse({ error: 'forbidden' }, 403),
    });
    const pa = server(fetchImpl);

    const decision = await pa.charge({ price: '0.002 USD' }).handle({
      headers: { authorization: 'L402 MAC:PRE' },
      method: 'POST',
    });

    expect(decision.action).toBe('reject');
    if (decision.action !== 'reject') throw new Error('unreachable');
    expect(decision.status).toBe(403);
  });

  it('402 already_consumed (single-use replay) → re-challenge, not reject', async () => {
    const xPayment = encodeXPayment(x402Payment);
    let challengeCalls = 0;
    const { fetchImpl } = makeFetch({
      verify: () =>
        jsonResponse({ allowed: false, status: 'already_consumed', reason: 'already_consumed' }, 402),
      challenge: () => {
        challengeCalls += 1;
        return jsonResponse(bothRailsChallenge);
      },
    });
    const pa = server(fetchImpl);

    const decision = await pa.charge({ price: '0.002 USD' }).handle({
      headers: { 'x-payment': xPayment, 'x-payment-charge-id': 'chg_1' },
      method: 'POST',
    });

    expect(decision.action).toBe('challenge');
    expect(challengeCalls).toBe(1);
  });

  it('403 scope_mismatch → re-challenge for this resource, not reject', async () => {
    let challengeCalls = 0;
    const { fetchImpl } = makeFetch({
      verify: () =>
        jsonResponse({ allowed: false, status: 'scope_mismatch', reason: 'scope_mismatch' }, 403),
      challenge: () => {
        challengeCalls += 1;
        return jsonResponse(bothRailsChallenge);
      },
    });
    const pa = server(fetchImpl);

    const decision = await pa.charge({ price: '0.002 USD' }).handle({
      headers: { authorization: 'L402 MAC:PRE' },
      method: 'POST',
    });

    expect(decision.action).toBe('challenge');
    expect(challengeCalls).toBe(1);
  });

  it('threads scope (resource + method) into challenge and verify when a route is known', async () => {
    const xPayment = encodeXPayment(x402Payment);
    let challengeBody: Record<string, unknown> = {};
    let verifyBody: Record<string, unknown> = {};
    const { fetchImpl } = makeFetch({
      challenge: (body) => {
        challengeBody = body;
        return jsonResponse(bothRailsChallenge);
      },
      verify: (body) => {
        verifyBody = body;
        return jsonResponse({ allowed: true, status: 'settled', transaction_id: 't' });
      },
    });
    const pa = server(fetchImpl);
    const handler = pa.charge({ price: '0.002 USD' });

    // No proof → challenge carries the scope.
    await handler.handle({ headers: {}, method: 'get', resource: '/api/report' });
    expect(challengeBody).toMatchObject({ resource: '/api/report', method: 'GET' });

    // Proof → verify echoes the same scope.
    await handler.handle({
      headers: { 'x-payment': xPayment },
      method: 'get',
      resource: '/api/report',
    });
    expect(verifyBody).toMatchObject({ rail: 'x402', resource: '/api/report', method: 'GET' });
  });

  it('explicit ChargeOptions scope (from mount) overrides the request resource', async () => {
    let challengeBody: Record<string, unknown> = {};
    const { fetchImpl } = makeFetch({
      challenge: (body) => {
        challengeBody = body;
        return jsonResponse(bothRailsChallenge);
      },
    });
    const pa = server(fetchImpl);

    await pa
      .charge({ price: '0.002 USD', resource: '/mounted', method: 'POST' })
      .handle({ headers: {}, method: 'POST', resource: '/ignored' });

    expect(challengeBody).toMatchObject({ resource: '/mounted', method: 'POST' });
  });
});

describe('decodeXPayment UTF-8 handling', () => {
  it('correctly decodes UTF-8 base64 strings containing non-ASCII characters', () => {
    // UTF-8 string: {"greeting":"Héllö 🚀"}
    const payload = '{"greeting":"Héllö 🚀"}';
    const base64 = Buffer.from(payload, 'utf-8').toString('base64');
    const result = decodeXPayment(base64);
    expect(result).toEqual({ greeting: 'Héllö 🚀' });
  });

  it('correctly decodes UTF-8 base64 strings without global Buffer (edge/browser simulation)', () => {
    const payload = '{"greeting":"Héllö 🚀"}';
    const base64 = Buffer.from(payload, 'utf-8').toString('base64');

    const savedBuffer = globalThis.Buffer;
    try {
      // Simulate environment without global Buffer
      // @ts-ignore
      delete (globalThis as any).Buffer;

      const result = decodeXPayment(base64);
      expect(result).toEqual({ greeting: 'Héllö 🚀' });
    } finally {
      globalThis.Buffer = savedBuffer;
    }
  });
});

