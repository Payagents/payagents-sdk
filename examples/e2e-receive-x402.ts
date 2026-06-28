/**
 * examples/e2e-receive-x402.ts — live end-to-end for the x402 RECEIVE path.
 *
 * Plays both roles against the live backend + CDP facilitator:
 *   1. Resource server  — an Express route gated by the SDK's pa.charge().express().
 *   2. Paying agent      — hits the route, gets a 402 + charge_id, signs an EXACT
 *      EIP-3009 USDC authorization with x402-fetch, and retries. The agent echoes
 *      the charge_id back via the X-Payment-Charge-Id header so the stateless
 *      middleware can correlate the verify call.
 *
 * The whole loop is: challenge → wallet pays exact amount → verify(charge_id +
 * decoded payload) → CDP facilitator settles → route runs.
 *
 * Requirements (real money + live services):
 *   PAYAGENTS_API_KEY        receiving key with can_receive + x402 in accepted_rails
 *   PAYAGENTS_API_URL        backend base URL (e.g. http://localhost:8080)
 *   PAYER_PRIVATE_KEY        0x… key of a Base wallet funded with USDC + a little ETH
 *   PRICE                    optional, default "0.002 USD"
 *
 * Run:
 *   npm i -D x402-fetch viem            # paying-agent deps (not SDK deps)
 *   PAYAGENTS_API_KEY=... PAYAGENTS_API_URL=... PAYER_PRIVATE_KEY=0x... \
 *     npx tsx examples/e2e-receive-x402.ts
 */
import express from 'express';
import type { AddressInfo } from 'node:net';
import { PayAgents, CHARGE_ID_HEADER } from '../src';
import type { PaymentContext } from '../src';

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Set ${name}`);
  return v;
}

async function main() {
  const apiKey = required('PAYAGENTS_API_KEY');
  const baseUrl = required('PAYAGENTS_API_URL');
  const payerKey = required('PAYER_PRIVATE_KEY');
  const price = process.env.PRICE ?? '0.002 USD';

  // x402-fetch + viem are the PAYING agent's tools, not SDK deps. Imported
  // lazily so the example file only needs them when actually run.
  const { wrapFetchWithPayment } = await import('x402-fetch');
  const { privateKeyToAccount } = await import('viem/accounts');
  const account = privateKeyToAccount(payerKey as `0x${string}`);

  // --- Role 1: SDK-gated resource server ---------------------------------
  const pa = PayAgents.server({ apiKey, baseUrl });
  const app = express();
  app.use(express.json());
  app.post('/tool', pa.charge({ price }).express(), (req, res) => {
    const ctx = (req as express.Request & { payagents?: PaymentContext }).payagents;
    res.json({ result: 'premium data', paidBy: ctx });
  });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/tool`;
  console.log(`Resource server up at ${url} (price ${price})`);

  // --- Role 2: paying agent ----------------------------------------------
  // x402-fetch auto-handles 402 → sign exact authorization → retry with
  // X-PAYMENT. We layer a tiny wrapper that captures the charge_id from the
  // first 402 and echoes it back via the SDK's correlation header.
  let chargeId: string | undefined;
  const baseFetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    if (chargeId) headers.set(CHARGE_ID_HEADER, chargeId);
    const res = await fetch(input, { ...init, headers });
    const echoed = res.headers.get(CHARGE_ID_HEADER);
    if (echoed) chargeId = echoed; // captured from the 402, replayed on retry
    return res;
  };
  const payingFetch = wrapFetchWithPayment(baseFetch, account);

  console.log('Paying agent calling the gated route…');
  const res = await payingFetch(url, { method: 'POST' });
  const body = await res.json();

  console.log(`\nFinal status: ${res.status}`);
  console.log(JSON.stringify(body, null, 2));

  server.close();
  if (res.status === 200) {
    console.log('\n✅ x402 receive e2e settled — CDP facilitator accepted the payment.');
  } else {
    console.log('\n❌ Not settled — inspect the body/reason above.');
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
