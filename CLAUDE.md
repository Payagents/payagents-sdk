# payagents SDK — project notes

Thin TypeScript SDK over the PayAgents backend API. **All intelligence (routing,
policy, rails, facilitator, settlement) lives server-side.** This package is only
HTTP + framework glue. Two surfaces: **sending** (`client.pay()`) and **receiving**
(`pa.charge()` middleware).

Not published to npm — validated locally via `npm link`.

## Layout

```
src/
  index.ts          public exports
  client.ts         PayAgents class — pay() (sending) + static server() factory
  http.ts           HttpClient: bearer auth, JSON, throws PayAgentsError on non-2xx
  errors.ts         PayAgentsError (single error, discriminate on .code) + normalizeErrorCode
  types.ts          shared wire/result types
  server/
    core.ts         PayAgentsServer + ChargeHandler (framework-agnostic handle()) + mount()
    express.ts      toExpressMiddleware — req/res duck-typed (no hard express dep)
    fastify.ts      toFastifyPreHandler — request/reply duck-typed (no hard fastify dep)
    mount.ts        mountCharges() — declarative "METHOD /path" → charge manifest
tests/              vitest, mock fetch (29 tests)
examples/           send.ts, receive-express.ts, receive-fastify.ts, receive-mount.ts,
                    smoke.ts, e2e-receive-x402.ts
```

## Build / test

- `npm run build` — tsup, dual ESM (`.mjs`) + CJS (`.cjs`) + `.d.ts`/`.d.cts`.
- `npm run typecheck` — `tsc --noEmit`, strict + `noUncheckedIndexedAccess`. Covers
  src/tests/examples (excludes `examples/e2e-receive-x402.ts`, which imports
  paying-agent deps `x402-fetch`/`viem` that the SDK does not ship).
- `npm test` — vitest. Note: the esbuild worker occasionally flakes with "No test
  suite found" on the first run on this machine; just re-run.

## Backends wrapped

- `POST /v1/pay` — sending. `client.pay()` maps snake_case → camelCase.
- `POST /v1/charge/challenge` — receiving. Issues the 402.
- `POST /v1/charge/verify` — receiving. Discriminated by rail.

`baseUrl` resolves: constructor arg → `PAYAGENTS_API_URL` env → production default.
`fetch` is injectable (tests / non-global-fetch runtimes).

## Sending — `client.pay()`

```ts
const c = new PayAgents({ apiKey });
const r = await c.pay(endpoint, { maxAmount: '0.01 USD', payload?, rail? });
// → { txId, status, settled, rail?, amount?, proof?, response?, balanceAfter?, failoverOccurred? }
```

Only `txId` + `status` are guaranteed. `settled === (status === 'settled')`; a
policy-gated `requires_approval` (HTTP 202) resolves with `settled:false` and **no**
rail/amount/proof — the payment is not complete.

## Receiving — `pa.charge()`

One import, both frameworks via adapter methods on the returned handler:

```ts
const pa = PayAgents.server({ apiKey });
app.post('/tool', pa.charge({ price: '0.002 USD' }).express(), handler);          // Express
fastify.post('/tool', { preHandler: pa.charge({ price:'0.002 USD' }).fastify() }, handler); // Fastify
```

`express` + `fastify` are **optional** peer deps (`peerDependenciesMeta.optional`);
sending-only users install neither. The adapters duck-type req/res and take only
type-only framework imports, so nothing is required at runtime.

**Declarative manifest** (alt to per-route): `pa.mount(app, { 'GET /x': { price, handler } })`
registers each entry as a real framed route (`app[method](path, gate, handler)` for
Express, `app.route({ method, url, preHandler, handler })` for Fastify). Framework is
duck-typed (`mount.ts` `isFastify` = has `route` **and** `addHook`). Reuses the
framework router — no custom path matching. Per-route `charge()` stays the form for
dynamic (per-request) pricing.

### Core: `ChargeHandler.handle()` is pure

Takes normalized `{ headers, method, resource? }`, returns a `ChargeDecision`:
- `challenge` (402) — no proof → calls `/charge/challenge`, then **relays the backend's
  `advertise` block verbatim** (status + headers + body). The SDK does NOT shape the 402.
- `proceed` — verified → attaches `req.payagents = { transactionId, amountUsd, rail, chargeId? }`.
- `pending` (202) — backend returned 202 `verifying` (settlement in flight); route does NOT run.
- `reject` — terminal error.

Adapters translate the decision into framework calls. The adapters also derive the
**route pattern** (`req.route?.path` / `request.routeOptions?.url`) as `resource`, and
`mount()` sets `resource`/`method` from the route key — see Access scope below.

## The 402 advertisement comes from the backend (SDK is a relay)

`POST /v1/charge/challenge` returns a ready-to-emit **`advertise` block**
(`{ status:402, headers, body }`) — the backend shapes ALL protocol details:
- x402: the `accepts` array (canonical PaymentRequirements) + the base64
  **`Payment-Required`** header.
- l402: the **`WWW-Authenticate: L402 macaroon="…", invoice="…"`** header.
- the **`X-Payment-Charge-Id`** echo header.

`buildChallengeDecision` just copies `advertise.headers`/`advertise.body` onto the 402
and merges its own `last_error` retry hint. **No protocol shaping lives in the SDK** —
when x402 evolves (version, asset, CAIP-2), only the backend changes, and the same
builder feeds verify, so advertise == verify by construction. A non-SDK developer can
hit `/charge/challenge` and `res.status(advertise.status).set(advertise.headers).json(advertise.body)`.

## x402 / l402 proof handling (verify path — genuine SDK glue)

- **l402**: incoming `Authorization: L402 <macaroon>:<preimage>` → verify body
  `{ rail:'l402', macaroon, preimage, resource?, method? }`.
- **x402**: incoming base64 `X-PAYMENT` header. `decodeXPayment()` base64-decodes to JSON
  and forwards the **entire object untouched** as `payment_payload`. The wallet signs its
  own EIP-3009 authorization nonce — the SDK never reads/injects/overrides it.
  Verify body: `{ rail:'x402', payment_payload, charge_id?, resource?, method? }`.

### Access scope (single-use, per-route)

A charge is bound to a route: the SDK sends `resource` (route **pattern**, stable across
the 402 and the paid retry) + `method` on both challenge and verify. The backend is
single-use — a verified charge is consumed for that one call. So replaying a proof, or
presenting it at a different route, comes back as a denial (see the table) and the SDK
re-challenges. Scope is auto-derived by the adapters / `mount()`; `charge({ resource, method })`
can override it.

### charge_id is optional / best-effort

The backend correlates the x402 charge from the **signed authorization**
(`payTo` + exact `value`, scoped to the receiving key), not from a server nonce.
The SDK includes `charge_id` only when the agent echoed it back (the
`X-Payment-Charge-Id` response header advertised on the 402, or an embedded
`charge_id` in the payload); otherwise it omits it. Echoing is an optimization that
lets the backend pin the exact charge instead of FIFO-matching same-price charges.

### Exact-scheme correctness

The backend enforces it: the authorization `value` must **equal**
`max_amount_required` exactly (no rounding/padding/over-covering) and `to` must
**equal** `pay_to`. Violations come back terminal as `requirements_mismatch`.

### Verify status mapping (`handle()`)

| Backend | SDK decision |
|---|---|
| 200 `{ allowed:true, settled / credited }` | `proceed` (route runs; charge now consumed) |
| 202 `verifying` | `pending` (202; retry) |
| 422 `invalid_payment` (`bad_signature` / `requirements_mismatch` / `nonce_replayed` / `invalid_macaroon`) | re-`challenge`, `reason` under `last_error` |
| 402 `already_consumed` (single-use proof spent) | re-`challenge` (pay again for the new call) |
| 403 `scope_mismatch` (proof paid a different route) | re-`challenge` for this route |
| 403 `{ error:'forbidden' }` (ownership) / 404 `charge_not_found` / 410 `charge_expired` | `reject` |

`already_consumed` (402) and `scope_mismatch` (403) collide with other codes, so the SDK
discriminates on the body `status` field, not the HTTP code.

## Errors

Single `PayAgentsError` — discriminate on `.code`
(`policy_error | insufficient_balance | payment_failed | rail_unavailable |
invalid_payment | not_found | expired | forbidden | unauthorized | bad_request |
http_error | network_error | unknown_error`), plus `.status` and `.body`.
`http.ts` reads the error discriminator from `code` → `error` → `status`
(charge endpoints use `status`, e.g. 422 `{ status:'invalid_payment', reason }`).

## Status

- SDK is a true thin relay against the deployed backend: challenge → relay
  `advertise`; verify → status→decision mapping; scope (`resource`/`method`) +
  single-use handled. typecheck 0 errors, build clean, **29/29 tests pass**.
- Backend (sibling repo `c:\Users\sarao\payagents`) is **deployed** with the
  self-sufficient challenge `advertise` block, single-use + scope metering, the
  shared x402 requirements builder, CDP facilitator auth, and live BTC/USD rates.
- `ChargeChallenge.advertise` is required; the old in-SDK 402 shaping is gone.
- **Remaining: live validation only** (no code changes expected): `client.pay()`
  and the receive gate against the live backend with real keys / funded wallets.

## Do NOT (deferred phases)

Publish to npm · build Hono/other adapters · build a React SDK or CLI.
