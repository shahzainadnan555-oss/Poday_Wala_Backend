/**
 * Admin - user-facing labels shared by admin DTOs. OWNER: WS2.
 */

/** Explains the refund decision of an admin cancellation. */
export function refundLabelFor(mode: 'FULL' | 'PARTIAL' | 'NONE' | 'MANUAL_REVIEW'): string {
  switch (mode) {
    case 'FULL':
      return 'Full refund requested - finance approves and completes it in Finance > Refunds.';
    case 'PARTIAL':
      return 'Partial refund requested - finance approves and completes it in Finance > Refunds. Poday Wala keeps the rest (work already done).';
    case 'MANUAL_REVIEW':
      return 'The refund could not be requested automatically - finance was alerted to refund it manually.';
    case 'NONE':
    default:
      return 'No refund (nothing to refund, or Poday Wala keeps the payment for work done).';
  }
}
