/**
 * BOOKING and MILESTONE payment purpose handlers + periodic jobs - OWNER: PROJECTS.
 *
 * Imported once by src/app.ts (side effect). Handlers live in ./payments.ts (see src/modules/payments/registry.ts
 * for the contract); jobs (quotation/invite expiry, recurring cycles, approval reminders, re-matching) in
 * ./background-jobs.ts.
 */
import { registerPaymentPurpose } from '../payments/registry';
import './background-jobs';
import { bookingPaymentHandler, milestonePaymentHandler } from './payments';

registerPaymentPurpose('BOOKING', bookingPaymentHandler);
registerPaymentPurpose('MILESTONE', milestonePaymentHandler);
