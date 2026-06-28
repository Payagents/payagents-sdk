/**
 * examples/receive-mount.ts — declarative manifest demo (`pa.mount()`).
 *
 *   npx tsx --env-file=.env examples/receive-mount.ts            # Express (default)
 *   FRAMEWORK=fastify npx tsx --env-file=.env examples/receive-mount.ts
 *
 * Registers a pricing manifest in one place; each entry becomes a real gated
 * route. Unpaid calls get a 402 advertising both rails; paid calls run the
 * handler and credit your balance.
 *
 * Needs: PAYAGENTS_API_URL, PAYAGENTS_API_KEY (a can_receive key).
 */
import { PayAgents } from '../src';
import type { PaymentContext } from '../src';

const apiKey = process.env.PAYAGENTS_API_KEY;
if (!apiKey) throw new Error('Set PAYAGENTS_API_KEY (see .env.example)');

const pa = PayAgents.server({ apiKey, baseUrl: process.env.PAYAGENTS_API_URL });
const port = Number(process.env.PORT ?? 3000);

/** Pull the verified-payment context off whichever framework's request object. */
function paidBy(req: { payagents?: PaymentContext }) {
  return req.payagents;
}

async function main() {
  if ((process.env.FRAMEWORK ?? 'express') === 'fastify') {
    const Fastify = (await import('fastify')).default;
    const app = Fastify();

    pa.mount(app, {
      'GET /api/report': {
        price: '0.002 USD',
        handler: async (request: { payagents?: PaymentContext }) => ({
          report: 'quarterly numbers', paidBy: paidBy(request),
        }),
      },
      'POST /tool': {
        price: '0.01 USD',
        settlement: 'confirmed',
        handler: async (request: { payagents?: PaymentContext }) => ({
          result: 'premium tool output', paidBy: paidBy(request),
        }),
      },
    });

    await app.listen({ port });
    banner('Fastify');
  } else {
    const express = (await import('express')).default;
    const app = express();
    app.use(express.json());

    pa.mount(app, {
      'GET /api/report': {
        price: '0.002 USD',
        handler: (req: { payagents?: PaymentContext }, res: { json: (b: unknown) => void }) =>
          res.json({ report: 'quarterly numbers', paidBy: paidBy(req) }),
      },
      'POST /tool': {
        price: '0.01 USD',
        settlement: 'confirmed',
        handler: (req: { payagents?: PaymentContext }, res: { json: (b: unknown) => void }) =>
          res.json({ result: 'premium tool output', paidBy: paidBy(req) }),
      },
    });

    app.listen(port, () => banner('Express'));
  }
}

function banner(framework: string) {
  console.log(`${framework} manifest demo on http://localhost:${port}`);
  console.log('Mounted (gated) routes:');
  console.log('  GET  /api/report   0.002 USD');
  console.log('  POST /tool         0.01 USD (confirmed)');
  console.log('\nTry an unpaid call (expect 402 advertising both rails):');
  console.log(`  curl -i http://localhost:${port}/api/report`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
