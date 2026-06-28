import type { PayAgentsServer } from './core';
import type { ChargeRoutes } from '../types';

const METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
] as const;

type Method = (typeof METHODS)[number];

/** Fastify exposes `route()` + `addHook()`; Express has `route()` but no hooks. */
interface Fastifyish {
  route(opts: {
    method: string;
    url: string;
    preHandler: unknown;
    handler: unknown;
  }): unknown;
  addHook: unknown;
}

interface Expressish {
  [method: string]: (path: string, ...handlers: unknown[]) => unknown;
}

function isFastify(app: unknown): app is Fastifyish {
  return (
    typeof app === 'object' &&
    app !== null &&
    typeof (app as Fastifyish).route === 'function' &&
    typeof (app as { addHook?: unknown }).addHook === 'function'
  );
}

function parseRouteKey(key: string): { method: Method; path: string } {
  const match = key.trim().match(/^([A-Za-z]+)\s+(\/\S*)$/);
  if (!match || !match[1] || !match[2]) {
    throw new Error(`Invalid route key "${key}" (expected "METHOD /path")`);
  }
  const method = match[1].toUpperCase() as Method;
  if (!METHODS.includes(method)) {
    throw new Error(`Unsupported method "${method}" in route key "${key}"`);
  }
  return { method, path: match[2] };
}

/**
 * Register a declarative charge manifest onto an Express or Fastify app. Each
 * entry becomes a real route (`app[method](path, gate, handler)` for Express,
 * `app.route({ method, url, preHandler, handler })` for Fastify), so the
 * framework's own router handles path matching — the SDK never re-implements it.
 *
 * The framework (`express` / `fastify`) is detected by duck-typing the app, so
 * neither is a hard dependency of the SDK.
 */
export function mountCharges(
  server: PayAgentsServer,
  app: unknown,
  routes: ChargeRoutes,
): void {
  const fastify = isFastify(app);

  for (const [key, route] of Object.entries(routes)) {
    const { method, path } = parseRouteKey(key);
    const { handler, ...chargeOptions } = route;
    // The manifest key IS the route pattern + method — bind the charge's access
    // scope to it deterministically (so a proof can't be spent on another route).
    const charge = server.charge({ ...chargeOptions, resource: path, method });

    if (fastify) {
      app.route({
        method,
        url: path,
        preHandler: charge.fastify(),
        handler,
      });
      continue;
    }

    const expressApp = app as Expressish;
    const register = expressApp[method.toLowerCase()];
    if (typeof register !== 'function') {
      throw new Error(
        `App does not support method "${method}" — pass an Express or Fastify app.`,
      );
    }
    register.call(expressApp, path, charge.express(), handler);
  }
}
