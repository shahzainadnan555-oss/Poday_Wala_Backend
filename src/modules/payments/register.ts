/**
 * Payments background jobs + provider configuration check - OWNER: PAYMENTS.
 *
 * Single-vendor: the SUBSCRIPTION and SPONSORED_LISTING purposes stay in the enum but have NO handler, so
 * initiating them answers 503 PAYMENT_PURPOSE_UNAVAILABLE (seller plans and sponsored listings are gone).
 *
 * Imported once by src/app.ts (side effects). Also validates the payment provider configuration: in
 * production an invalid provider configuration (e.g. a sandbox URL with *_ENV=production) refuses to boot;
 * in development it is logged and the provider stays disabled.
 */
import { env } from '../../config/env';
import { logger } from '../../lib/logger';
import './jobs';
import { providerConfigProblems } from './providers';

const problems = providerConfigProblems();
if (problems.length > 0) {
  if (env.isProduction) throw new Error(`Invalid payment provider configuration:\n  - ${problems.join('\n  - ')}`);
  logger.warn({ problems }, 'Payment provider configuration problems - the affected providers stay disabled');
}
