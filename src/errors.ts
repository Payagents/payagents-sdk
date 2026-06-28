/**
 * Discriminating error codes surfaced by the PayAgents backend.
 * `unknown_error` is the fallback when the backend does not provide a code.
 */
export type PayAgentsErrorCode =
  | 'policy_error'
  | 'insufficient_balance'
  | 'payment_failed'
  | 'rail_unavailable'
  | 'invalid_payment'
  | 'not_found'
  | 'expired'
  | 'forbidden'
  | 'unauthorized'
  | 'bad_request'
  | 'http_error'
  | 'network_error'
  | 'unknown_error';

export interface PayAgentsErrorInit {
  status: number;
  code: PayAgentsErrorCode;
  message: string;
  body?: unknown;
  cause?: unknown;
}

/**
 * The single error type thrown by the SDK. Discriminate on `code` rather than
 * `instanceof` subclasses to keep things simple and bundler-friendly.
 */
export class PayAgentsError extends Error {
  readonly status: number;
  readonly code: PayAgentsErrorCode;
  readonly body: unknown;

  constructor(init: PayAgentsErrorInit) {
    super(init.message);
    this.name = 'PayAgentsError';
    this.status = init.status;
    this.code = init.code;
    this.body = init.body;
    if (init.cause !== undefined) {
      // Node 16.9+ supports the standard `cause` option, but we set it
      // explicitly so it survives transpilation targets too.
      (this as { cause?: unknown }).cause = init.cause;
    }
    Object.setPrototypeOf(this, PayAgentsError.prototype);
  }

  is(code: PayAgentsErrorCode): boolean {
    return this.code === code;
  }
}

/**
 * Best-effort mapping of HTTP status + backend-provided code string onto our
 * typed code union.
 */
export function normalizeErrorCode(
  status: number,
  rawCode?: unknown,
): PayAgentsErrorCode {
  if (typeof rawCode === 'string') {
    const known: PayAgentsErrorCode[] = [
      'policy_error',
      'insufficient_balance',
      'payment_failed',
      'rail_unavailable',
      'invalid_payment',
      'not_found',
      'expired',
      'forbidden',
      'unauthorized',
      'bad_request',
    ];
    const normalized = rawCode.trim().toLowerCase();
    const match = known.find((c) => c === normalized);
    if (match) return match;
    // Backend-specific aliases.
    if (normalized === 'charge_not_found') return 'not_found';
    if (normalized === 'charge_expired') return 'expired';
  }
  switch (status) {
    case 400:
      return 'bad_request';
    case 401:
      return 'unauthorized';
    case 403:
      return 'forbidden';
    case 402:
      return 'payment_failed';
    case 404:
      return 'not_found';
    case 410:
      return 'expired';
    case 422:
      return 'invalid_payment';
    default:
      return status >= 400 ? 'http_error' : 'unknown_error';
  }
}
