/**
 * Phase 1 smoke test — proves the SDK can reach the backend and the receive
 * contract parses. Issues a charge CHALLENGE (no funds move) and prints the
 * resulting 402 decision.
 *
 *   npx tsx --env-file=.env examples/smoke.ts
 *
 * Needs: PAYAGENTS_API_URL, PAYAGENTS_API_KEY (a can_receive key).
 */
import { PayAgents, PayAgentsError } from '../src';

async function main() {
  const apiKey = process.env.PAYAGENTS_API_KEY;
  const baseUrl = process.env.PAYAGENTS_API_URL;
  if (!apiKey || !baseUrl) {
    throw new Error('Set PAYAGENTS_API_URL and PAYAGENTS_API_KEY (see .env.example)');
  }

  console.log(`→ ${baseUrl}  POST /v1/charge/challenge  (no funds move)\n`);

  const pa = PayAgents.server({ apiKey, baseUrl });

  // Optionally restrict rails to isolate backend issues, e.g. RAILS=x402
  const railsEnv = process.env.RAILS?.trim();
  const rails = railsEnv
    ? (railsEnv.split(',').map((r) => r.trim()) as ('l402' | 'x402')[])
    : undefined;
  if (rails) console.log(`  (restricting rails to: ${rails.join(', ')})\n`);

  try {
    const decision = await pa
      .charge({ price: '0.002 USD', ...(rails ? { rails } : {}) })
      .handle({ headers: {}, method: 'POST' });

    if (decision.action !== 'challenge') {
      console.log('Unexpected decision (expected a 402 challenge):');
      console.log(JSON.stringify(decision, null, 2));
      process.exitCode = 1;
      return;
    }

    console.log('✅ Backend reachable + auth OK. 402 challenge issued.');
    console.log('  status        :', decision.status);
    console.log('  charge_id hdr :', decision.headers['X-Payment-Charge-Id']);
    console.log('  WWW-Authn     :', decision.headers['WWW-Authenticate'] ?? '(no l402)');
    console.log('\n  body:');
    console.log(JSON.stringify(decision.body, null, 2));
  } catch (err) {
    if (err instanceof PayAgentsError) {
      console.error(`❌ PayAgentsError [${err.code}] status=${err.status}`);
      console.error('   message:', err.message);
      if (err.body) console.error('   body   :', JSON.stringify(err.body, null, 2));
      if (err.code === 'forbidden' || err.code === 'unauthorized') {
        console.error(
          '\n   (Auth/permission issue — check the key is valid and has can_receive + x402/l402 rails.)',
        );
      }
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
