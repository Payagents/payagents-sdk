/**
 * examples/receive-fastify.ts — receiving surface demo (Fastify).
 *
 *   PAYAGENTS_API_KEY=sk_live_... \
 *   PAYAGENTS_API_URL=https://api.payagents.com \
 *   npx tsx examples/receive-fastify.ts
 *
 * Same gate as the Express demo, via a Fastify preHandler hook.
 */
import Fastify from 'fastify';
import { PayAgents } from '../src';
import type { PaymentContext } from '../src';

const apiKey = process.env.PAYAGENTS_API_KEY;
if (!apiKey) throw new Error('Set PAYAGENTS_API_KEY');

const pa = PayAgents.server({
  apiKey,
  baseUrl: process.env.PAYAGENTS_API_URL,
});

const app = Fastify({ logger: true });

app.post(
  '/tool',
  { preHandler: pa.charge({ price: '0.002 USD' }).fastify() },
  async (request) => {
    const ctx = (request as { payagents?: PaymentContext }).payagents;
    return { result: 'here is your premium data', paidBy: ctx };
  },
);

const port = Number(process.env.PORT ?? 3000);
app
  .listen({ port })
  .then(() => {
    console.log(`Fastify demo listening on http://localhost:${port}`);
    console.log(`Try:  curl -i -X POST http://localhost:${port}/tool`);
  })
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
