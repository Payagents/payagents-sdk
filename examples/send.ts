/**
 * examples/send.ts — sending surface demo.
 *
 *   PAYAGENTS_API_KEY=sk_live_... \
 *   PAYAGENTS_API_URL=https://api.payagents.com \
 *   npx tsx examples/send.ts https://some-x402-endpoint.example/api
 *
 * Pays for and calls a paid (x402/l402) endpoint. All routing/policy/rail
 * selection happens server-side.
 */
import { PayAgents, PayAgentsError } from '../src';

async function main() {
  const apiKey = process.env.PAYAGENTS_API_KEY;
  if (!apiKey) throw new Error('Set PAYAGENTS_API_KEY');

  const endpoint =
    process.argv[2] ?? 'https://x402.example/paid-weather?city=SF';

  const client = new PayAgents({
    apiKey,
    // baseUrl falls back to PAYAGENTS_API_URL or the production default.
    baseUrl: process.env.PAYAGENTS_API_URL,
  });

  try {
    const result = await client.pay(endpoint, {
      maxAmount: '0.01 USD',
      payload: { note: 'hello from the payagents SDK' },
      // rail: 'x402', // optionally force a rail
    });

    console.log('Paid call succeeded:');
    console.log('  txId            ', result.txId);
    console.log('  status          ', result.status);
    console.log('  rail            ', result.rail);
    console.log('  amount          ', result.amount);
    console.log('  balanceAfter    ', result.balanceAfter);
    console.log('  failoverOccurred', result.failoverOccurred);
    console.log('  response        ', JSON.stringify(result.response, null, 2));
  } catch (err) {
    if (err instanceof PayAgentsError) {
      console.error(`PayAgentsError [${err.code}] (${err.status}): ${err.message}`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}

main();
