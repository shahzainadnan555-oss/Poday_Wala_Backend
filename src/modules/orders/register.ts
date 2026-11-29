/**
 * ORDER payment purpose handler + order background jobs - OWNER: COMMERCE.
 *
 * Imported once by src/app.ts (side effects):
 *   - registerPaymentPurpose('ORDER', orderPaymentHandler) - see ./payment-handler.ts
 *     resolvePayable = the OrderGroup total for its customer while AWAITING_PAYMENT and not expired;
 *     onSucceeded / onFailed / onRefunded update orders, stock, commission records and the ledger
 *     idempotently inside the payment transaction.
 *   - registerJob('orders.expireUnpaid' / 'orders.autoComplete') - see ./jobs.ts (started by server.ts).
 */
import { registerPaymentPurpose } from '../payments/registry';
import './jobs';
import { orderPaymentHandler } from './payment-handler';

registerPaymentPurpose('ORDER', orderPaymentHandler);
