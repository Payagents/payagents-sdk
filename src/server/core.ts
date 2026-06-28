import { HttpClient } from '../http';
import { PayAgentsError } from '../errors';
import type {
  ChargeChallenge,
  ChargeDecision,
  ChargeOptions,
  ChargeRoutes,
  NormalizedRequest,
  Rail,
  VerifyRequest,
  VerifyResult,
} from '../types';
import type { ExpressMiddleware } from './express';
import type { FastifyPreHandler } from './fastify';
import { toExpressMiddleware } from './express';
import { toFastifyPreHandler } from './fastify';
import { mountCharges } from './mount';

export interface PayAgentsServerOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}

/**
 * Header the paying agent echoes the `charge_id` back on, so the stateless
 * middleware can correlate the verify call with the charge it issued in the
 * preceding 402. Advertised in the 402 response (header + body).
 */
export const CHARGE_ID_HEADER = 'X-Payment-Charge-Id';

/**
 * Detected payment proof carried by an incoming request.
 */
type DetectedProof =
  | { rail: 'x402'; xPayment: string }
  | { rail: 'l402'; macaroon: string; preimage: string }
  | undefined;

/** Access scope bound to a charge (route pattern + method). */
type ChargeScope = { resource?: string; method?: string };

/**
 * Framework-agnostic charge handler. `handle()` is pure: it takes normalized
 * request data and returns a decision. Adapters (`.express()`, `.fastify()`)
 * translate that decision into framework calls.
 */
export class ChargeHandler {
  constructor(
    private readonly http: HttpClient,
    private readonly options: ChargeOptions,
  ) {}

  async handle(req: NormalizedRequest): Promise<ChargeDecision> {
    // Access scope: bind the charge to this route. Use the route PATTERN (stable
    // across the 402 and the paid retry), never the raw URL. Sent as a pair
    // (resource+method) only when a resource is available; otherwise the charge
    // is unscoped (single-use only). The backend enforces both must match.
    const resource = this.options.resource ?? req.resource;
    const method = (this.options.method ?? req.method)?.toUpperCase();
    const scope: ChargeScope = resource ? { resource, method } : {};

    const proof = detectProof(req.headers);

    if (!proof) {
      return this.challenge(scope);
    }

    try {
      const verifyReq = this.buildVerifyRequest(proof, req.headers, scope);
      const result = await this.http.post<VerifyResult>(
        '/v1/charge/verify',
        verifyReq,
      );
      return await this.decisionFromVerify(result, proof.rail, verifyReq, scope);
    } catch (err) {
      if (err instanceof PayAgentsError) {
        const bodyStatus = errorBodyStatus(err.body);
        // Retryable denials → re-issue a fresh challenge for THIS request:
        //  - invalid_payment (bad_signature / requirements_mismatch / nonce_replayed)
        //  - already_consumed (single-use proof spent → pay again for the new call)
        //  - scope_mismatch (proof paid a different endpoint → pay for this one)
        // (already_consumed is a 402 → 'payment_failed' code, scope_mismatch a 403
        //  → 'forbidden' code, so we discriminate on the body `status`.)
        if (
          err.code === 'invalid_payment' ||
          bodyStatus === 'already_consumed' ||
          bodyStatus === 'scope_mismatch'
        ) {
          return this.challenge(scope, extractReason(err.body));
        }
        // 404 charge_not_found / 410 charge_expired / 403 forbidden (ownership) → terminal.
        if (
          err.code === 'expired' ||
          err.code === 'not_found' ||
          err.code === 'forbidden'
        ) {
          return {
            action: 'reject',
            status: err.status || 410,
            body: err.body ?? { error: err.code, message: err.message },
          };
        }
        // Other backend errors surface as a reject with the upstream status.
        return {
          action: 'reject',
          status: err.status >= 400 ? err.status : 502,
          body: err.body ?? { error: err.code, message: err.message },
        };
      }
      throw err;
    }
  }

  /** Adapter: produce Express middleware for this charge. */
  express(): ExpressMiddleware {
    return toExpressMiddleware(this);
  }

  /** Adapter: produce a Fastify preHandler hook for this charge. */
  fastify(): FastifyPreHandler {
    return toFastifyPreHandler(this);
  }

  private async challenge(
    scope: ChargeScope,
    lastError?: { reason: string },
  ): Promise<ChargeDecision> {
    const body: Record<string, unknown> = {
      price: this.options.price,
      settlement: this.options.settlement ?? 'optimistic',
    };
    if (this.options.rails && this.options.rails.length > 0) {
      body.rails = this.options.rails;
    }
    // Bind the charge to the route it pays for (resource+method pair).
    if (scope.resource) {
      body.resource = scope.resource;
      if (scope.method) body.method = scope.method;
    }

    const challenge = await this.http.post<ChargeChallenge>(
      '/v1/charge/challenge',
      body,
    );

    return buildChallengeDecision(challenge, lastError);
  }

  private buildVerifyRequest(
    proof: NonNullable<DetectedProof>,
    headers: Record<string, string | string[] | undefined>,
    scope: ChargeScope,
  ): VerifyRequest {
    // Echo the same scope the charge was issued with so the backend's scope
    // check passes (it requires resource AND method to match).
    const scopeFields = scope.resource
      ? { resource: scope.resource, ...(scope.method ? { method: scope.method } : {}) }
      : {};

    if (proof.rail === 'l402') {
      return {
        rail: 'l402',
        macaroon: proof.macaroon,
        preimage: proof.preimage,
        ...scopeFields,
      };
    }
    // The whole decoded X-PAYMENT object is forwarded untouched; the wallet
    // generated its own authorization nonce. The backend correlates the charge
    // from the signed authorization (payTo + exact value). If the agent also
    // echoed the charge_id back, we forward it so the backend can pin the exact
    // charge rather than fall back to FIFO matching — but it's optional.
    const payment_payload = decodeXPayment(proof.xPayment);
    const chargeId = extractChargeId(headers, payment_payload);
    return {
      rail: 'x402',
      ...(chargeId ? { charge_id: chargeId } : {}),
      payment_payload,
      ...scopeFields,
    };
  }

  private async decisionFromVerify(
    result: VerifyResult,
    rail: Rail,
    verifyReq: VerifyRequest,
    scope: ChargeScope,
  ): Promise<ChargeDecision> {
    // Defensive: a 200 that explicitly denies access is never a proceed.
    if (result.allowed === false) {
      return this.challenge(scope, extractReason(result));
    }
    if (result.status === 'settled' || result.status === 'credited') {
      return {
        action: 'proceed',
        context: {
          transactionId: result.transaction_id ?? '',
          amountUsd: result.amount_usd ?? 0,
          rail,
          ...(verifyReq.rail === 'x402' && verifyReq.charge_id
            ? { chargeId: verifyReq.charge_id }
            : {}),
        },
      };
    }
    if (result.status === 'verifying') {
      // 202 — settlement in flight. Non-terminal: tell the agent to retry.
      return {
        action: 'pending',
        status: 202,
        body: {
          status: 'verifying',
          message: 'Payment is being verified; retry shortly.',
        },
      };
    }
    // Backend returned 2xx but the payment did not settle (or allowed:false) →
    // re-challenge.
    return this.challenge(scope, extractReason(result));
  }
}

export class PayAgentsServer {
  private readonly http: HttpClient;

  constructor(opts: PayAgentsServerOptions) {
    this.http = new HttpClient(opts);
  }

  /** Build a charge handler for a given price/settlement/rails. */
  charge(opts: ChargeOptions): ChargeHandler {
    return new ChargeHandler(this.http, opts);
  }

  /**
   * Register a declarative charge manifest onto an Express or Fastify app.
   *
   * @example
   *   const pa = PayAgents.server({ apiKey });
   *   pa.mount(app, {
   *     'GET /api/report': { price: '0.002 USD', handler: reportHandler },
   *     'POST /tool':      { price: '0.01 USD',  handler: toolHandler },
   *   });
   */
  mount(app: unknown, routes: ChargeRoutes): void {
    mountCharges(this, app, routes);
  }
}

/* ------------------------------------------------------------------ *
 * Pure helpers (exported for testing)
 * ------------------------------------------------------------------ */

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      const v = headers[key];
      if (Array.isArray(v)) return v[0];
      return v;
    }
  }
  return undefined;
}

export function detectProof(
  headers: Record<string, string | string[] | undefined>,
): DetectedProof {
  const xPayment = headerValue(headers, 'x-payment');
  if (xPayment && xPayment.trim()) {
    return { rail: 'x402', xPayment: xPayment.trim() };
  }

  const auth = headerValue(headers, 'authorization');
  if (auth) {
    const match = /^L402\s+(.+)$/i.exec(auth.trim());
    if (match && match[1]) {
      const creds = match[1].trim();
      const sep = creds.indexOf(':');
      if (sep !== -1) {
        const macaroon = creds.slice(0, sep).trim();
        const preimage = creds.slice(sep + 1).trim();
        if (macaroon && preimage) {
          return { rail: 'l402', macaroon, preimage };
        }
      }
    }
  }

  return undefined;
}

/**
 * Decode an x402 `X-PAYMENT` header into its payment payload object. The header
 * is a base64-encoded JSON payload; we base64-decode to JSON and forward the
 * entire object untouched as `payment_payload`. The expected spec shape is:
 *
 *   {
 *     x402Version,
 *     scheme,
 *     network,
 *     payload: {
 *       signature,
 *       authorization: { from, to, value, validAfter, validBefore, nonce }
 *     }
 *   }
 *
 * The authorization `nonce` is generated by the wallet — we never read,
 * inject, or override it. Correlation is by `charge_id`, not nonce.
 */
export function decodeXPayment(xPayment: string): unknown {
  try {
    return JSON.parse(base64Decode(xPayment));
  } catch {
    // Not base64 JSON — try parsing as raw JSON, else keep the raw string.
    try {
      return JSON.parse(xPayment);
    } catch {
      return xPayment;
    }
  }
}

/**
 * Resolve the `charge_id` to correlate this verify with. Primarily read from
 * the header the agent echoes back from the 402; falls back to a top-level
 * `charge_id` on the decoded payment payload if a client embeds it there.
 */
function extractChargeId(
  headers: Record<string, string | string[] | undefined>,
  payload: unknown,
): string {
  const fromHeader = headerValue(headers, CHARGE_ID_HEADER);
  if (fromHeader && fromHeader.trim()) return fromHeader.trim();

  if (payload && typeof payload === 'object') {
    const id = (payload as Record<string, unknown>).charge_id;
    if (typeof id === 'string' && id) return id;
  }
  return '';
}

/** Read the discriminating `status` field off a backend error body. */
function errorBodyStatus(body: unknown): string | undefined {
  if (body && typeof body === 'object') {
    const status = (body as Record<string, unknown>).status;
    if (typeof status === 'string') return status;
  }
  return undefined;
}

/** Pull an invalid_payment `reason` out of a verify result or error body. */
function extractReason(source: unknown): { reason: string } | undefined {
  if (source && typeof source === 'object') {
    const reason = (source as Record<string, unknown>).reason;
    if (typeof reason === 'string' && reason) return { reason };
  }
  return undefined;
}

function base64Decode(input: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(input, 'base64').toString('utf-8');
  }
  const atobFn = (globalThis as { atob?: (s: string) => string }).atob;
  if (!atobFn) {
    throw new Error('No base64 decoder available');
  }
  const binary = atobFn(input);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder().decode(bytes);
  }
  return decodeURIComponent(
    Array.prototype.map
      .call(bytes, (byte: number) => {
        return '%' + ('00' + byte.toString(16)).slice(-2);
      })
      .join(''),
  );
}

/**
 * Relay the backend's ready-to-emit 402. `/v1/charge/challenge` returns an
 * `advertise` block (status + headers + body) already shaped for the protocol
 * (x402 `accepts` + base64 `Payment-Required`, L402 `WWW-Authenticate`, the
 * `X-Payment-Charge-Id` echo header). The SDK just copies it onto the response —
 * no protocol knowledge lives here. The only thing the SDK adds is `last_error`,
 * its own retry hint, merged into the body.
 */
export function buildChallengeDecision(
  challenge: ChargeChallenge,
  lastError?: { reason: string },
): ChargeDecision {
  const { headers, body } = challenge.advertise;
  return {
    // A challenge is always a 402 (the backend's advertise.status is 402 too).
    action: 'challenge',
    status: 402,
    headers,
    body: lastError && isRecord(body) ? { ...body, last_error: lastError } : body,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}
