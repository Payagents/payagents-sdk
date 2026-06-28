import { HttpClient } from './http';
import { PayAgentsServer } from './server/core';
import type {
  PayOptions,
  PayResult,
  RawPayResponse,
} from './types';

export interface PayAgentsOptions {
  apiKey: string;
  /** Override the API base URL (defaults to PAYAGENTS_API_URL or production). */
  baseUrl?: string;
  /** Injectable fetch (for tests / non-global-fetch runtimes). */
  fetch?: typeof fetch;
}

/**
 * The sending surface. `client.pay()` wraps POST /v1/pay.
 */
export class PayAgents {
  private readonly http: HttpClient;

  constructor(opts: PayAgentsOptions) {
    this.http = new HttpClient(opts);
  }

  /**
   * Pay for and call a paid endpoint. All routing/policy/rail decisions happen
   * server-side; this just forwards the request and maps the response.
   */
  async pay(endpoint: string, opts: PayOptions): Promise<PayResult> {
    const body: Record<string, unknown> = {
      endpoint,
      maxAmount: opts.maxAmount,
    };
    if (opts.payload !== undefined) body.payload = opts.payload;
    if (opts.rail) body.rail = opts.rail;

    const raw = await this.http.post<RawPayResponse>('/v1/pay', body);

    return {
      txId: raw.txId,
      status: raw.status,
      // requires_approval (202) / pending are NOT settled — they carry no proof.
      settled: raw.status === 'settled',
      rail: raw.rail,
      amount: raw.amount,
      proof: raw.proof,
      response: raw.response,
      balanceAfter: raw.balance_after,
      failoverOccurred: raw.failover_occurred ?? false,
    };
  }

  /**
   * Build the receiving surface (charge middleware factory).
   *
   * @example
   *   const pa = PayAgents.server({ apiKey });
   *   app.post('/tool', pa.charge({ price: '0.002 USD' }).express(), handler);
   */
  static server(opts: PayAgentsOptions): PayAgentsServer {
    return new PayAgentsServer(opts);
  }
}
