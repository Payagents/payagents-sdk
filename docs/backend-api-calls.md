# PayAgents Backend API Calls

Every HTTP call this SDK makes to the PayAgents backend. There are **three**
endpoints, all `POST`. All intelligence (routing, policy, rails, facilitator,
settlement) lives server-side; the SDK is HTTP + framework glue.

## Common conventions

- **Base URL** resolves: constructor `baseUrl` arg → `PAYAGENTS_API_URL` env →
  production default `https://api.payagents.io` (trailing slashes stripped).
  See [src/http.ts](../src/http.ts).
- **Auth**: `Authorization: Bearer <apiKey>` on every request.
- **Headers**: `Content-Type: application/json`, `Accept: application/json`.
- **Body**: JSON-encoded; omitted for bodiless requests.
- **Errors**: any non-2xx throws a single `PayAgentsError` (discriminate on
  `.code`, plus `.status` and `.body`). The error discriminator is read from the
  body `code` → `error` → `status` (charge endpoints use `status`).

| Endpoint | Method | SDK surface | Source |
|---|---|---|---|
| `/v1/pay` | POST | `client.pay()` (sending) | [src/client.ts:39](../src/client.ts#L39) |
| `/v1/charge/challenge` | POST | `pa.charge()` — issues the 402 | [src/server/core.ts:142](../src/server/core.ts#L142) |
| `/v1/charge/verify` | POST | `pa.charge()` — verifies the proof | [src/server/core.ts:71](../src/server/core.ts#L71) |

---

## 1. `POST /v1/pay` — Sending

Pay for and call a paid endpoint. Called by `client.pay(endpoint, opts)`.

**Request body** ([src/client.ts:31-39](../src/client.ts#L31-L39)):

```jsonc
{
  "endpoint": "https://...",   // required — the paid endpoint to call
  "maxAmount": "0.01 USD",     // required — spend cap for this call
  "payload": { },              // optional — arbitrary JSON forwarded to endpoint
  "rail": "x402"               // optional — force a rail ("l402" | "x402")
}
```

**Response** (snake_case, mapped to camelCase by the SDK; `RawPayResponse`):

```jsonc
{
  "txId": "tx_...",            // always present
  "status": "settled",         // "settled" | "requires_approval" (202) | "pending" | ...
  "rail": "x402",              // omitted on requires_approval/pending
  "amount": 0.01,
  "proof": "...",
  "response": { },             // data returned by the paid endpoint (only when settled)
  "balance_after": 12.34,
  "failover_occurred": false   // only set when a rail failover happened
}
```

Notes: `requires_approval` (HTTP 202) means a policy gated the payment — not
completed, carries no rail/amount/proof; resolve the approval and retry.

---

## 2. `POST /v1/charge/challenge` — Receiving (issue 402)

Called when an incoming request has **no payment proof**. The SDK turns the
response into a `402` decision. See
[src/server/core.ts:125-148](../src/server/core.ts#L125-L148).

**Request body**:

```jsonc
{
  "price": "0.002 USD",        // required — ChargeOptions.price
  "settlement": "optimistic",  // "optimistic" (default) | "confirmed"
  "rails": ["x402", "l402"],   // optional — only sent when configured
  "resource": "/api/report",   // access scope (route PATTERN, not raw URL) — when available
  "method": "GET"              // access scope — only sent alongside resource
}
```

**Response** (`ChargeChallenge`):

```jsonc
{
  "charge_id": "chg_...",      // correlation id; echoed back on verify
  "amount_usd": 0.002,
  "rails": ["x402", "l402"],
  "challenge": {
    "x402": {
      "pay_to": "0x...",       // authorization `to` must equal this exactly
      "asset": "0x...",        // token contract (e.g. USDC)
      "network": "base",
      "scheme": "exact",
      "max_amount_required": "2000",  // authorization `value` must equal exactly
      "x402_version": 2,
      "max_timeout_seconds": 60,
      "extra": { "name": "USD Coin", "version": "2" }
    },
    "l402": {
      "macaroon": "...",
      "invoice": "..."
    }
  },
  "expires_at": "2026-..."
}
```

The SDK advertises `charge_id` both in the 402 body and via the
`X-Payment-Charge-Id` response header so the paying agent can echo it back.

---

## 3. `POST /v1/charge/verify` — Receiving (verify proof)

Called when an incoming request **carries a payment proof** (an `X-PAYMENT`
header for x402, or `Authorization: L402 <macaroon>:<preimage>` for l402).
Discriminated by rail. See
[src/server/core.ts:150-182](../src/server/core.ts#L150-L182).

**Request body — x402**:

```jsonc
{
  "rail": "x402",
  "charge_id": "chg_...",      // optional / best-effort — only when echoed back
  "payment_payload": { },      // the entire decoded X-PAYMENT object, forwarded untouched
  "resource": "/api/report",   // scope — echoed to match the charge
  "method": "GET"
}
```

**Request body — l402**:

```jsonc
{
  "rail": "l402",
  "macaroon": "...",
  "preimage": "...",
  "resource": "/api/report",
  "method": "GET"
}
```

The x402 `payment_payload` is the base64-decoded `X-PAYMENT` JSON, forwarded
untouched — the wallet signs its own EIP-3009 authorization nonce; the SDK never
reads/injects/overrides it. `charge_id` is optional: the backend correlates from
the signed authorization (`payTo` + exact `value`, scoped to the receiving key),
and echoing just lets it pin the exact charge instead of FIFO-matching.

**Response** (`VerifyResult`) and how the SDK maps it to a decision:

```jsonc
{
  "status": "settled",         // see mapping below
  "allowed": true,             // false on a 200 that denies → re-challenge
  "reason": "bad_signature",   // present on invalid_payment / denial
  "transaction_id": "tx_...",
  "amount_usd": 0.002,
  "balance_after": 12.34
}
```

| Backend response | SDK decision |
|---|---|
| 200 `settled` / `credited` | `proceed` — route runs, `req.payagents` attached |
| 202 `verifying` | `pending` (202) — settlement in flight; retry; route does NOT run |
| 422 `invalid_payment` (`bad_signature` / `requirements_mismatch` / `nonce_replayed` / `invalid_macaroon`) | re-`challenge`, surfaces `reason` under `last_error` |
| 402 `already_consumed` | re-`challenge` (single-use proof spent → pay again) |
| 403 `scope_mismatch` | re-`challenge` (proof paid a different endpoint) |
| 404 `charge_not_found` / 410 `charge_expired` / 403 `forbidden` (ownership) | `reject` (terminal) |
| other 4xx/5xx | `reject` with upstream status (or 502) |
