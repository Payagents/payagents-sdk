export type Rail = 'l402' | 'x402';

export type SettlementMode = 'optimistic' | 'confirmed';

/* ------------------------------------------------------------------ *
 * Sending — POST /v1/pay
 * ------------------------------------------------------------------ */

export interface PayOptions {
  /** Spend cap for this call, e.g. "0.01 USD". */
  maxAmount: string;
  /** Arbitrary JSON forwarded to the paid endpoint. */
  payload?: unknown;
  /** Force a specific rail instead of letting the backend route. */
  rail?: Rail;
}

/**
 * Outcome of a pay attempt. `settled` is the happy path; `requires_approval`
 * (HTTP 202) means a policy gated the payment — it is NOT completed and carries
 * no rail/amount/proof; the caller must resolve the approval and retry.
 */
export type PayStatus = 'settled' | 'requires_approval' | 'pending' | string;

/**
 * Raw snake_case response from POST /v1/pay. Only `txId` + `status` are always
 * present: a `requires_approval` (202) response omits rail/amount/proof/response,
 * and `failover_occurred` is only set when a rail failover actually happened.
 */
export interface RawPayResponse {
  txId: string;
  status: PayStatus;
  rail?: Rail;
  amount?: number;
  proof?: string;
  response?: unknown;
  balance_after?: number;
  failover_occurred?: boolean;
}

/** Camel-cased result returned by `client.pay()`. */
export interface PayResult {
  txId: string;
  status: PayStatus;
  /** Whether the payment settled (vs requires_approval / pending). */
  settled: boolean;
  rail?: Rail;
  amount?: number;
  proof?: string;
  /** The actual data returned by the paid endpoint (absent unless settled). */
  response?: unknown;
  balanceAfter?: number;
  failoverOccurred?: boolean;
}

/* ------------------------------------------------------------------ *
 * Receiving — POST /v1/charge/challenge
 * ------------------------------------------------------------------ */

/**
 * x402 exact-scheme payment requirements from the challenge.
 *
 * The backend no longer issues a server-side nonce. The wallet generates its
 * own EIP-3009 authorization nonce when it signs, and the backend correlates
 * the charge by `charge_id` (top-level on the challenge), not by nonce.
 *
 * Exact-scheme rules the client MUST honour (the backend enforces them and
 * returns terminal `requirements_mismatch` otherwise):
 *   - the authorization `value` must equal `max_amount_required` exactly
 *     (do not round/pad/over-cover)
 *   - the authorization `to` must equal `pay_to`
 */
export interface X402ChallengeData {
  /** Recipient address the authorization's `to` must equal exactly. */
  pay_to: string;
  /** Token contract address (e.g. USDC). */
  asset: string;
  /** Settlement network, e.g. "base". */
  network: string;
  /** x402 scheme, e.g. "exact". */
  scheme: string;
  /** Atomic amount the authorization `value` must equal exactly. */
  max_amount_required: string;
  /** x402 protocol version advertised by the backend (v2 on Base mainnet). */
  x402_version?: number;
  /** Authorization deadline window the wallet should honour. */
  max_timeout_seconds?: number;
  /** EIP-712 domain hints (name/version) the facilitator rebuilds with. */
  extra?: { name?: string; version?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface L402ChallengeData {
  macaroon: string;
  invoice: string;
  [key: string]: unknown;
}

export interface ChargeChallenge {
  /** Correlation id for this charge; echoed back on verify. */
  charge_id: string;
  amount_usd: number;
  rails: Rail[];
  /** Structured advertisement (build your own 402 if you don't use `advertise`). */
  challenge: {
    x402?: X402ChallengeData;
    l402?: L402ChallengeData;
  };
  expires_at: string;
  /**
   * Ready-to-emit 402 — the backend shapes the protocol (x402 `accepts` + base64
   * `Payment-Required`, L402 `WWW-Authenticate`, the charge-id echo header). The
   * SDK copies this onto the response verbatim.
   */
  advertise: {
    status: number;
    headers: Record<string, string>;
    body: unknown;
  };
}

/* ------------------------------------------------------------------ *
 * Receiving — POST /v1/charge/verify
 * ------------------------------------------------------------------ */

/**
 * x402 verify body. `payment_payload` is the entire decoded X-PAYMENT object,
 * untouched (the nonce field is gone — the wallet signs its own).
 *
 * `charge_id` is optional/best-effort: the backend primarily correlates the
 * charge from the signed authorization (payTo + exact value, scoped to the
 * receiving key). When the agent does echo the charge_id back (e.g. an
 * SDK-aware client via {@link NormalizedRequest} headers), we forward it so the
 * backend can pin the exact charge instead of falling back to FIFO matching.
 */
export type VerifyRequest =
  | {
      rail: 'x402';
      charge_id?: string;
      payment_payload: unknown;
      /** Access scope: the request this proof is spent on (must match the charge). */
      resource?: string;
      method?: string;
    }
  | { rail: 'l402'; macaroon: string; preimage: string; resource?: string; method?: string };

export type VerifyStatus =
  | 'settled'
  | 'credited'
  | 'verifying'
  | 'invalid_payment'
  // Single-use charge already spent (replay) → 402. Retryable with a fresh charge.
  | 'already_consumed'
  // Proof presented at a different resource/method than it paid for → 403.
  | 'scope_mismatch'
  | string;

/** Reason accompanying a 422 invalid_payment. All are retryable. */
export type InvalidPaymentReason =
  | 'bad_signature'
  | 'requirements_mismatch'
  | 'nonce_replayed'
  | 'invalid_macaroon'
  | string;

export interface VerifyResult {
  status: VerifyStatus;
  /** Whether access is granted. true on settle/credit; false on a denial. */
  allowed?: boolean;
  /** Present on 422 invalid_payment / denial responses. */
  reason?: InvalidPaymentReason;
  transaction_id?: string;
  amount_usd?: number;
  balance_after?: number;
  [key: string]: unknown;
}

/* ------------------------------------------------------------------ *
 * Charge handler (framework-agnostic core)
 * ------------------------------------------------------------------ */

export interface ChargeOptions {
  /** Price to charge, e.g. "0.002 USD". */
  price: string;
  /** Settlement mode; defaults to 'optimistic'. */
  settlement?: SettlementMode;
  /** Rails to advertise; defaults to whatever the API key accepts. */
  rails?: Rail[];
  /**
   * Explicit access scope. Normally derived from the route (pattern + method) by
   * the adapters; `mount()` sets it from the route key. When set, the charge is
   * bound to this resource+method and a proof can't be spent on another endpoint.
   */
  resource?: string;
  method?: string;
}

/**
 * A framework route handler (Express `(req, res[, next])` or Fastify
 * `(request, reply)`). Passed through to the framework untouched.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RouteHandler = (...args: any[]) => unknown;

/** One entry of a charge manifest: charge config plus the route's handler. */
export interface ChargeRoute extends ChargeOptions {
  handler: RouteHandler;
}

/**
 * Declarative charge manifest, keyed by `"METHOD /path"`, e.g.
 * `{ 'GET /api/report': { price: '0.002 USD', handler } }`. Each entry is
 * registered as a real route with the charge gate in front.
 */
export type ChargeRoutes = Record<string, ChargeRoute>;

/** Context attached to the request once payment is verified. */
export interface PaymentContext {
  transactionId: string;
  amountUsd: number;
  rail: Rail;
  /** The charge this payment settled (x402). */
  chargeId?: string;
}

/** Normalized request the pure `handle()` step operates on. */
export interface NormalizedRequest {
  headers: Record<string, string | string[] | undefined>;
  method: string;
  /**
   * The route the request matched, as a stable PATTERN (e.g. "/api/report"),
   * NOT the raw URL — it must be identical between the 402 and the paid retry.
   * Used as the charge's access scope; omitted when no pattern is available.
   */
  resource?: string;
}

export type ChargeDecision =
  | {
      action: 'challenge';
      status: 402;
      headers: Record<string, string>;
      body: unknown;
    }
  | {
      action: 'proceed';
      context: PaymentContext;
    }
  | {
      // Settlement is in flight (backend returned 202 verifying). Non-terminal:
      // the agent should retry shortly. The route does NOT run yet.
      action: 'pending';
      status: 202;
      body: unknown;
    }
  | {
      action: 'reject';
      status: number;
      body: unknown;
    };
