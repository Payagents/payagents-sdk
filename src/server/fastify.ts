import type { ChargeHandler } from './core';
import type { PaymentContext, NormalizedRequest } from '../types';

/**
 * Minimal structural types so we don't take a hard dependency on `fastify`
 * (it's an optional peer). Any Fastify request/reply satisfies these.
 */
interface FastifyRequestLike {
  headers: Record<string, string | string[] | undefined>;
  method: string;
  /** The matched route options, e.g. `{ url: '/api/report' }` (the pattern). */
  routeOptions?: { url?: string };
  /** Raw URL incl. query (fallback). */
  url?: string;
  payagents?: PaymentContext;
}

interface FastifyReplyLike {
  code(statusCode: number): FastifyReplyLike;
  headers(headers: Record<string, string>): FastifyReplyLike;
  send(body?: unknown): unknown;
}

export type FastifyPreHandler = (
  request: FastifyRequestLike,
  reply: FastifyReplyLike,
) => Promise<void>;

export function toFastifyPreHandler(
  handler: ChargeHandler,
): FastifyPreHandler {
  return async (request, reply) => {
    const normalized: NormalizedRequest = {
      headers: request.headers,
      method: request.method,
      // Route PATTERN (e.g. "/api/report"), stable across the 402 + paid retry.
      // Strip any query string from the raw-url fallback.
      resource: request.routeOptions?.url ?? request.url?.split('?')[0],
    };

    const decision = await handler.handle(normalized);

    switch (decision.action) {
      case 'challenge':
        await reply.code(decision.status).headers(decision.headers).send(decision.body);
        return;
      case 'proceed':
        request.payagents = decision.context;
        // Returning without sending lets the route handler run.
        return;
      case 'pending':
        await reply.code(decision.status).send(decision.body);
        return;
      case 'reject':
        await reply.code(decision.status).send(decision.body);
        return;
    }
  };
}
