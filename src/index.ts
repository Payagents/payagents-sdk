export { PayAgents } from './client';
export type { PayAgentsOptions } from './client';

export {
  PayAgentsServer,
  ChargeHandler,
  CHARGE_ID_HEADER,
  decodeXPayment,
  buildChallengeDecision,
  detectProof,
} from './server/core';
export type { PayAgentsServerOptions } from './server/core';
export { mountCharges } from './server/mount';

export { PayAgentsError, normalizeErrorCode } from './errors';
export type { PayAgentsErrorCode, PayAgentsErrorInit } from './errors';

export { HttpClient, DEFAULT_BASE_URL } from './http';
export type { HttpClientOptions } from './http';

export type { ExpressMiddleware } from './server/express';
export type { FastifyPreHandler } from './server/fastify';

export type {
  Rail,
  SettlementMode,
  PayOptions,
  PayResult,
  RawPayResponse,
  ChargeOptions,
  ChargeRoute,
  ChargeRoutes,
  RouteHandler,
  ChargeChallenge,
  X402ChallengeData,
  L402ChallengeData,
  VerifyRequest,
  VerifyResult,
  VerifyStatus,
  InvalidPaymentReason,
  ChargeDecision,
  PaymentContext,
  NormalizedRequest,
} from './types';
