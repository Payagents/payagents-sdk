import type { ChargeHandler } from './core';
import type { PaymentContext, NormalizedRequest } from '../types';

/**
 * Minimal structural types so we don't take a hard dependency on `express`
 * (it's an optional peer). Any Express req/res satisfies these.
 */
interface ExpressReqLike {
  headers: Record<string, string | string[] | undefined>;
  method: string;
  /** The matched route layer, e.g. `{ path: '/api/report' }`. */
  route?: { path?: string };
  /** Path without query string (fallback when no route pattern is available). */
  path?: string;
  baseUrl?: string;
  payagents?: PaymentContext;
}

interface ExpressResLike {
  status(code: number): ExpressResLike;
  set(headers: Record<string, string>): ExpressResLike;
  json(body: unknown): unknown;
  send(body?: unknown): unknown;
}

type ExpressNext = (err?: unknown) => void;

export type ExpressMiddleware = (
  req: ExpressReqLike,
  res: ExpressResLike,
  next: ExpressNext,
) => Promise<void>;

export function toExpressMiddleware(handler: ChargeHandler): ExpressMiddleware {
  return (req, res, next) => {
    const normalized: NormalizedRequest = {
      headers: req.headers,
      method: req.method,
      // Prefer the route PATTERN (stable across the 402 + paid retry) over the
      // concrete path. `baseUrl` + `route.path` reconstructs the full pattern
      // when mounted on a sub-router.
      resource: routePattern(req),
    };

    // Express ignores the returned promise; we return it so callers/tests can
    // await completion.
    return handler
      .handle(normalized)
      .then((decision) => {
        switch (decision.action) {
          case 'challenge':
            res.status(decision.status).set(decision.headers).json(decision.body);
            return;
          case 'proceed':
            req.payagents = decision.context;
            next();
            return;
          case 'pending':
            res.status(decision.status).json(decision.body);
            return;
          case 'reject':
            res.status(decision.status).json(decision.body);
            return;
        }
      })
      .catch((err) => next(err));
  };
}

function routePattern(req: ExpressReqLike): string | undefined {
  if (req.route?.path) {
    return `${req.baseUrl ?? ''}${req.route.path}` || undefined;
  }
  return req.path || undefined;
}
