# payagents

TypeScript SDK for the [PayAgents](https://payagents.io) API. It does two things:

- **Send payments** — `client.pay(url, { maxAmount })` pays for and calls any
  paid (x402 / l402) endpoint on behalf of your agent.
- **Receive payments** — `pa.charge({ price }).express()` / `.fastify()` gates one
  of your routes behind payment with a single line of middleware.

All the hard parts — rail selection, policy, settlement, the x402 facilitator —
live server-side. This package is a thin, typed HTTP + framework wrapper.

```bash
npm install payagents
```

> `express` and `fastify` are **optional** peer dependencies. If you only send
> payments, install neither. If you receive, install whichever framework you use.

---

## 1. Sending — pay for an endpoint

You're an agent that needs data from a paid API. `pay()` handles the 402
handshake, the payment, and returns the endpoint's response.

```ts
import { PayAgents, PayAgentsError } from 'payagents';

const client = new PayAgents({ apiKey: process.env.PAYAGENTS_API_KEY! });

try {
  const r = await client.pay('https://weather.example/api', {
    maxAmount: '0.01 USD',      // hard spend cap for this call
    payload: { city: 'SF' },    // optional — forwarded to the endpoint
    // rail: 'x402',            // optional — force a rail instead of auto-routing
  });

  console.log(r.response);        // ← the actual data from the paid endpoint
  console.log(r.amount);          // what you were charged (number)
  console.log(r.rail);            // 'x402' | 'l402'
  console.log(r.balanceAfter);    // your remaining balance
} catch (err) {
  if (err instanceof PayAgentsError) {
    // e.g. 'insufficient_balance', 'policy_error', 'payment_failed'
    console.error(err.code, err.message);
  }
}
```

`pay()` returns:

```ts
{
  txId: string;
  status: 'settled' | 'requires_approval' | 'pending' | string;
  settled: boolean;          // true only when status === 'settled'
  rail?: 'x402' | 'l402';    // absent until settled
  amount?: number;
  proof?: string;
  response?: unknown;        // the paid endpoint's body (only when settled)
  balanceAfter?: number;
  failoverOccurred?: boolean;
}
```

> If a spend policy gates the payment, `pay()` resolves with
> `status: 'requires_approval'` and `settled: false` (no `proof`/`response`) —
> the payment is **not** complete. Resolve the approval, then retry.

---

## 2. Receiving — charge for your route

You're a developer who wants agents to pay per call. Create the server factory
once, then drop the middleware on any route. The same handler exposes both
`.express()` and `.fastify()` — one import, no subpaths.

### Express

```ts
import express from 'express';
import { PayAgents } from 'payagents';

const pa = PayAgents.server({ apiKey: process.env.PAYAGENTS_API_KEY! });
const app = express();

app.post('/tool', pa.charge({ price: '0.002 USD' }).express(), (req, res) => {
  // Runs ONLY after payment is verified.
  // req.payagents = { transactionId, amountUsd, rail, chargeId? }
  res.json({ data: 'premium result' });
});

app.listen(3000);
```

### Fastify

```ts
import Fastify from 'fastify';
import { PayAgents } from 'payagents';

const pa = PayAgents.server({ apiKey: process.env.PAYAGENTS_API_KEY! });
const app = Fastify();

app.post(
  '/tool',
  { preHandler: pa.charge({ price: '0.002 USD' }).fastify() },
  async (request) => {
    // request.payagents = { transactionId, amountUsd, rail, chargeId? }
    return { data: 'premium result' };
  },
);

app.listen({ port: 3000 });
```

That's the whole integration. An **unpaid** call gets a `402` advertising how to
pay (both rails your key accepts); a **paid** call runs your handler and credits
your balance.

### `charge()` options

```ts
pa.charge({
  price: '0.002 USD',
  settlement: 'optimistic',   // 'optimistic' (default) | 'confirmed'
  rails: ['x402', 'l402'],    // default: whatever your API key accepts
  resource: '/tool',          // optional scope override (normally auto-derived
  method: 'POST',             //   from the route; mount() sets it for you)
});
```

> **One charge = one call (single-use).** A verified payment is consumed for that
> request; replaying the same proof returns a fresh `402` (pay again), and a proof
> can't be spent on a different route. The gate derives the **scope**
> (`resource` + `method`) from the matched route pattern and binds the charge to
> it — so each paid call carries its own payment. You normally don't set
> `resource`/`method`; the adapters and `pa.mount()` do it automatically.

### Declarative manifest — `pa.mount()`

Prefer one place to see every paid route and its price? Register a manifest
keyed by `"METHOD /path"`. Each entry becomes a real route with the gate in
front — `pa.mount()` uses the framework's own router, so there's no custom path
matching. Works with both Express and Fastify (auto-detected):

```ts
const pa = PayAgents.server({ apiKey: process.env.PAYAGENTS_API_KEY! });

pa.mount(app, {
  'GET /api/report': { price: '0.002 USD', handler: reportHandler },
  'POST /tool':      { price: '0.01 USD', settlement: 'confirmed', handler: toolHandler },
});
// Express → app.get('/api/report', gate, reportHandler)
// Fastify → app.route({ method:'GET', url:'/api/report', preHandler: gate, handler: reportHandler })
```

Each entry takes the same fields as `charge()` (`price`, `settlement?`,
`rails?`) plus `handler`. The handler lives in the manifest entry — that's what
lets the gate attach as a real route/preHandler without re-implementing routing.
Your handler still receives `req.payagents` / `request.payagents` as usual.

> Pricing that depends on the request (per-user, per-params) can't live in a
> static manifest — use the per-route `pa.charge(...)` form for those.

### What your handler receives

After a verified payment, the request carries a `payagents` context:

```ts
req.payagents // Express
request.payagents // Fastify
// → { transactionId: string; amountUsd: number; rail: 'x402'|'l402'; chargeId?: string }
```

---

## How a paying agent calls your gated route

The pattern is always the same **two-step handshake**: the first call returns a
`402` describing how to pay, the caller pays, then **repeats the identical
request** with a proof header attached. The second call runs your handler.

### With this SDK — one call, handshake automatic

If your agent uses this SDK, point `pay()` at the route. It does the 402, the
payment, and the retry for you, and hands back the route's response:

```ts
const r = await client.pay('https://your-api.example/tool', { maxAmount: '0.01 USD' });
console.log(r.response); // ← your gated route's body, after payment settled
```

### Without the SDK — pay, then retry the same request

A stock x402/l402 agent does the handshake by hand. Given a `402` like:

```jsonc
{
  "error": "payment_required",
  "charge_id": "2ff119e4-0e0c-4fe4-8873-3a589ed1b06e",
  "amount_usd": 0.002,
  "rails": ["l402", "x402"],
  "expires_at": "2026-06-27T14:39:05.006Z",
  "l402":  { "invoice": "lnbc30n1…", "macaroon": "eyJ…", "amount_sats": 3 },
  "accepts": [
    { "scheme": "exact", "network": "eip155:8453", "amount": "2000",
      "maxAmountRequired": "2000", "payTo": "0x520Dd1…",
      "asset": "0x833589fCD6…", "maxTimeoutSeconds": 60,
      "extra": { "name": "USD Coin", "version": "2" } }
  ]
}
```

pick **one** rail, produce its proof, and re-send the **exact same** method + URL
+ body — only adding the proof header:

**x402 (USDC on Base).** Sign an EIP-3009 authorization for **exactly** `amount`
(`"2000"` = 0.002 USDC, 6-decimals) paying **exactly** `payTo`, base64-encode the
x402 payload, and send it as `X-PAYMENT`:

```bash
curl -X POST https://your-api.example/tool \
  -H 'Content-Type: application/json' \
  -H "X-PAYMENT: $(echo -n "$X402_PAYLOAD_JSON" | base64 -w0)" \
  -d '{ "your": "original body" }'
```

> The `value` you sign must **equal** `amount` and `to` must **equal** `payTo`
> exactly — no rounding, padding, or over-covering, or the backend rejects it as
> `requirements_mismatch`. Echoing `charge_id` (header `X-Payment-Charge-Id` or in
> the payload) is optional; the backend correlates from the signed authorization.

#### x402 in Postman (step by step)

Same idea as l402, but the proof is a **signed authorization**, not a preimage.
Postman can't sign EIP-3009 — that one step happens in your wallet/signer — but it
sends the request. Using the `accepts[0]` entry from the `402` above:

1. **Send the original request** (e.g. `POST https://your-api.example/tool` with
   your JSON body). You get back `402` with an `accepts` array.
2. From `accepts[0]`, read **`network`** (`eip155:8453` = Base), **`asset`** (USDC),
   **`payTo`**, and **`amount`** (`"2000"` = 0.002 USDC, 6-decimals).
3. **In your wallet/signer**, sign an EIP-3009 authorization that pays **exactly
   `amount`** to **exactly `payTo`** for that `asset` on that `network`. Build the
   x402 payment payload JSON around it (the wallet's signature + authorization).
4. **Base64-encode** that payload JSON. Postman can't do this inline, so encode it
   first (any base64 tool, or your wallet/x402 lib emits it directly) and copy the
   result.
5. On the **same** request in Postman, open the **Headers** tab and add:
   `X-PAYMENT` = `<the base64 string>`. (Optional: `X-Payment-Charge-Id` =
   `<charge_id>` to pin the exact charge.)
6. **Re-send** before `expires_at`. You now get `200` and your route's body.

Equivalent raw HTTP (works in any client, not just Postman):

```http
POST /tool HTTP/1.1
Host: your-api.example
Content-Type: application/json
X-PAYMENT: eyJ4NDAyVmVyc2lvbiI6Mi…

{ "your": "original body" }
```

> Unlike l402, there's no terminal-only step here other than producing the signed
> payload — and that's a wallet concern, not a Postman one. If signing EIP-3009 by
> hand is a hassle, let the SDK's `client.pay()` do the whole handshake instead.

**l402 (Lightning).** Pay the `invoice` (e.g. with any LN wallet), take the
`preimage` the payment returns, and send it alongside the `macaroon` from the
`402`:

```bash
curl -X POST https://your-api.example/tool \
  -H 'Content-Type: application/json' \
  -H "Authorization: L402 <macaroon>:<preimage>" \
  -d '{ "your": "original body" }'
```

#### l402 in Postman (step by step)

No SDK, no terminal — just an HTTP client. Using the `402` body above:

1. **Send the original request** (e.g. `POST https://your-api.example/tool` with
   your JSON body). You get back `402` with the payment details.
2. From the response body, **copy `l402.invoice` and `l402.macaroon`**.
3. **Pay the invoice with any Lightning wallet.** The wallet returns a
   **preimage** (the payment receipt / proof of payment) — copy it.
4. On the **same** request in Postman, open the **Headers** tab and add:
   `Authorization` = `L402 <macaroon>:<preimage>` — one space after `L402`, a
   colon between the macaroon and the preimage, and no angle brackets.
5. **Re-send** the request before `expires_at`. You now get `200` and your
   route's body.

Equivalent raw HTTP (works in any client, not just Postman):

```http
POST /tool HTTP/1.1
Host: your-api.example
Content-Type: application/json
Authorization: L402 eyJ…:<preimage>

{ "your": "original body" }
```

> Same charge = one call: re-sending the same proof, or sending after
> `expires_at`, returns a fresh `402` — pay the new invoice and retry again.

In both cases the retried request is byte-for-byte the original plus the proof
header. On success the handler runs and the charge is **consumed** — the next
call starts a brand-new `402` (one charge = one call). A replayed proof, an
expired charge (after `expires_at`), or a proof aimed at a different route all
return a fresh `402` to pay again.

---

## What the gate does under the hood

1. **No proof on the request** → calls `POST /v1/charge/challenge` (with the
   route's `resource` + `method` as the charge's scope) → returns `402`:
   - x402: standard v2 body with an `accepts` array of exact-scheme requirements
     (`scheme`, `network`, `amount`, `payTo`, `asset`, `maxTimeoutSeconds`,
     `extra: { name, version }`).
   - l402: `WWW-Authenticate: L402 macaroon="…", invoice="…"`.
   - `charge_id` is included in the body and the `X-Payment-Charge-Id` header.
2. **Proof present** → calls `POST /v1/charge/verify` (echoing the same
   `resource` + `method`), then:

| Backend response | Outcome |
| --- | --- |
| `200` `{ allowed: true }` settled / credited | ✅ your route runs, `req.payagents` populated (charge now consumed) |
| `202` verifying | route held; SDK returns `202` (agent retries shortly) |
| `422` invalid_payment | fresh `402` re-issued (non-terminal); `reason` under `last_error` |
| `402` already_consumed | single-use proof already spent → fresh `402` (pay again for the new call) |
| `403` scope_mismatch | proof paid a different route → fresh `402` for this one |
| `403` forbidden / `404` / `410` | terminal reject with the upstream status |

> **x402 exact-scheme rule:** the wallet's authorization `value` must **equal**
> `amount` exactly (no rounding/padding) and `to` must **equal**
> `payTo`. The SDK forwards the wallet's signed payload untouched — it never
> reads or overrides the EIP-3009 nonce. `charge_id` is optional/best-effort: the
> backend correlates by the signed authorization, so a stock wallet that can't
> echo it still works.

### Framework-agnostic core

The adapters wrap a pure, framework-free step you can drive yourself:

```ts
const handler = pa.charge({ price: '0.002 USD' });
const decision = await handler.handle({ headers, method });
// decision.action: 'challenge' | 'proceed' | 'pending' | 'reject'
```

---

## Errors

Every failure is a single `PayAgentsError` — discriminate on `.code`:

```ts
import { PayAgentsError } from 'payagents';

try {
  await client.pay(url, { maxAmount: '0.01 USD' });
} catch (err) {
  if (err instanceof PayAgentsError) {
    err.code;    // 'policy_error' | 'insufficient_balance' | 'payment_failed'
                 // | 'rail_unavailable' | 'invalid_payment' | 'not_found'
                 // | 'expired' | 'forbidden' | 'unauthorized' | 'bad_request'
                 // | 'http_error' | 'network_error' | 'unknown_error'
    err.status;  // HTTP status (0 for network errors)
    err.body;    // raw backend error body
  }
}
```

---

## Configuration

```ts
new PayAgents({ apiKey, baseUrl?, fetch? });
PayAgents.server({ apiKey, baseUrl?, fetch? });
```

| Option    | Default                                                      |
| --------- | ----------------------------------------------------------- |
| `apiKey`  | _required_                                                  |
| `baseUrl` | `PAYAGENTS_API_URL` env var, else `https://api.payagents.io` |
| `fetch`   | global `fetch` (Node 18+); injectable for tests/runtimes    |

---

## Local development (`npm link`)

This package is installed via `npm link` during development (not yet on npm).

```bash
# In the SDK directory:
npm install
npm run build          # dual ESM + CJS + .d.ts in dist/
npm test               # vitest
npm link               # register globally

# In your project:
npm link payagents
```

### Runnable examples

The `examples/` directory has end-to-end demos (run with
[`tsx`](https://github.com/privatenumber/tsx); `--env-file=.env` loads your keys):

```bash
# Smoke test — issue a challenge against the live backend, no funds move:
npx tsx --env-file=.env examples/smoke.ts

# Sending / receiving demos:
npx tsx --env-file=.env examples/send.ts https://x402-endpoint.example
npx tsx --env-file=.env examples/receive-express.ts
npx tsx --env-file=.env examples/receive-fastify.ts
```

Copy `.env.example` → `.env` and fill in `PAYAGENTS_API_URL` and
`PAYAGENTS_API_KEY`.

---

## Scripts

| Script               | Description                      |
| -------------------- | ------------------------------- |
| `npm run build`      | Bundle to `dist/` (ESM+CJS+dts) |
| `npm run typecheck`  | `tsc --noEmit` (strict)         |
| `npm test`           | Run the vitest suite            |
| `npm run test:watch` | Watch mode                      |
