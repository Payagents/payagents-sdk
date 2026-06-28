/**
 * examples/receive-express.ts — receiving surface demo (Express).
 *
 *   PAYAGENTS_API_KEY=sk_live_... \
 *   PAYAGENTS_API_URL=https://api.payagents.com \
 *   npx tsx examples/receive-express.ts
 *
 * One pa.charge().express() line gates the /tool route. Unpaid calls get a 402
 * advertising both rails; paid calls (x402 or l402) run the handler and credit
 * the developer.
 */
import express from 'express';
import { PayAgents } from '../src';
import type { PaymentContext } from '../src';

const apiKey = process.env.PAYAGENTS_API_KEY;
if (!apiKey) throw new Error('Set PAYAGENTS_API_KEY');

const pa = PayAgents.server({
  apiKey,
  baseUrl: process.env.PAYAGENTS_API_URL,
});

const app = express();
app.use(express.json());

app.post(
  '/tool',
  pa.charge({ price: '0.002 USD' }).express(),
  (req, res) => {
    const ctx = (req as express.Request & { payagents?: PaymentContext })
      .payagents;
    res.json({
      result: 'here is your premium data',
      paidBy: ctx,
    });
  },
);

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => {
  console.log(`Express demo listening on http://localhost:${port}`);
  console.log(`Try:  curl -i -X POST http://localhost:${port}/tool`);
});
