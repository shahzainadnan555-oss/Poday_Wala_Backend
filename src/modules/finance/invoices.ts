/**
 * Invoices - created inside the payment-success transaction (gap-free numbers PW-INV-<year>-000123),
 * listed/read by their owner (or finance admins), and rendered as a printable branded HTML page that says
 * "Paid digitally via <method>" (never cash).
 *
 * Single-vendor: the issuer is always Poday Wala - business name, address and NTN come from the settings
 * `business.legalName`, `business.address`, `business.ntn` (empty = not printed). Delivery lines read
 * "Delivery" (no store name).
 */
import { Prisma, type Invoice, type Payment, type PaymentPurpose, type Tx, type User } from '../../lib/db';
import { html, rawHtml } from '../../lib/html';
import { maskPhone } from '../../lib/phone';
import { getSetting } from '../../lib/settings';
import { nextInvoiceNumber } from '../../lib/refs';
import { layout } from '../payments/html-page';
import { readMeta } from '../payments/meta';
import { METHOD_LABELS } from '../payments/types';
import { rupees } from '../payments/util';
import { lineDisplayName } from '../suppliers/colors';

/** One invoice line (whole PKR). */
export interface InvoiceLineItem {
  description: string;
  quantity: number;
  unitPrice: number;
  total: number;
}

export const PURPOSE_LABELS: Record<PaymentPurpose, string> = {
  ORDER: 'Materials order',
  BOOKING: 'Landscaping service booking',
  MILESTONE: 'Project milestone',
  AI_PACKAGE: 'AI Garden Designer package',
  SUBSCRIPTION: 'Legacy plan payment',
  SPONSORED_LISTING: 'Legacy listing payment',
};

/**
 * Itemised lines of a materials order (one per ordered product, with its size - "Snake Plant · Medium" - and
 * the unit price snapshot, plus one delivery line per supplier). Returns null - and the invoice falls back to
 * a single summary line - unless the lines reconcile exactly with the amount paid.
 */
async function orderInvoiceLines(tx: Tx, groupId: string, payable: number): Promise<{ lines: InvoiceLineItem[]; subtotal: number; checkoutDiscount: number } | null> {
  const group = await tx.orderGroup.findUnique({
    where: { id: groupId },
    select: {
      subtotal: true,
      deliveryTotal: true,
      discountTotal: true,
      total: true,
      orders: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          deliveryFee: true,
          supplier: { select: { businessName: true } },
          items: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { productName: true, variantLabel: true, color: true, quantity: true, unitPrice: true, lineTotal: true } },
        },
      },
    },
  });
  if (!group || group.total !== payable) return null;
  const lines: InvoiceLineItem[] = [];
  for (const order of group.orders) {
    for (const item of order.items) {
      lines.push({ description: lineDisplayName(item.productName, item.variantLabel, item.color), quantity: item.quantity, unitPrice: item.unitPrice, total: item.lineTotal });
    }
    if (order.deliveryFee > 0) lines.push({ description: 'Delivery', quantity: 1, unitPrice: order.deliveryFee, total: order.deliveryFee });
  }
  const subtotal = lines.reduce((sum, line) => sum + line.total, 0);
  if (lines.length === 0 || subtotal !== group.subtotal + group.deliveryTotal || subtotal - group.discountTotal !== payable) return null;
  return { lines, subtotal, checkoutDiscount: group.discountTotal };
}

/** Creates the invoice of a successful payment (idempotent: one invoice per payment). */
export async function createInvoiceForPayment(tx: Tx, payment: Payment): Promise<Invoice> {
  const existing = await tx.invoice.findUnique({ where: { paymentId: payment.id } });
  if (existing) return existing;
  const meta = readMeta(payment);
  const payable = typeof meta.payableAmount === 'number' ? meta.payableAmount : payment.amount;
  const discount = meta.discount?.amount ?? 0;
  const issuedAt = payment.paidAt ?? new Date();
  const itemized = payment.purpose === 'ORDER' ? await orderInvoiceLines(tx, payment.referenceId, payable) : null;
  const lineItems: InvoiceLineItem[] = itemized?.lines ?? [{ description: meta.description ?? PURPOSE_LABELS[payment.purpose], quantity: 1, unitPrice: payable, total: payable }];
  return tx.invoice.create({
    data: {
      number: await nextInvoiceNumber(tx, issuedAt),
      userId: payment.payerUserId,
      paymentId: payment.id,
      purpose: payment.purpose,
      referenceId: payment.referenceId,
      lineItems: lineItems as unknown as Prisma.InputJsonValue,
      subtotal: itemized?.subtotal ?? payable,
      discount: discount + (itemized?.checkoutDiscount ?? 0),
      total: payment.amount,
      issuedAt,
    },
  });
}

/** Who issued the invoice: always Poday Wala (details from settings; null = not set). */
export interface InvoiceIssuerDTO {
  name: string;
  legalName: string;
  ntn: string | null;
  address: string | null;
}

/** The invoice issuer from the business.* settings. */
export async function getInvoiceIssuer(): Promise<InvoiceIssuerDTO> {
  const [legalName, ntn, address] = await Promise.all([getSetting('business.legalName'), getSetting('business.ntn'), getSetting('business.address')]);
  return { name: 'Poday Wala', legalName: legalName.trim() || 'Poday Wala', ntn: ntn.trim() || null, address: address.trim() || null };
}

/** Invoice DTO. */
export interface InvoiceDTO {
  id: string;
  number: string;
  purpose: PaymentPurpose;
  purposeLabel: string;
  referenceId: string;
  lineItems: InvoiceLineItem[];
  subtotal: number;
  discount: number;
  total: number;
  currency: 'PKR';
  issuedAt: string;
  payment: { id: string; ref: string; method: Payment['method']; methodLabel: string; paidAt: string | null; status: Payment['status']; refundedAmount: number };
  /** Always Poday Wala (set by the route from settings). */
  issuer?: InvoiceIssuerDTO;
  /** Short-lived link to the printable HTML (set by the route). */
  htmlUrl?: string;
}

function lineItemsOf(invoice: Invoice): InvoiceLineItem[] {
  return Array.isArray(invoice.lineItems)
    ? (invoice.lineItems as unknown[]).flatMap((item) => {
        const row = item as Partial<InvoiceLineItem> | null;
        return row && typeof row.description === 'string' && typeof row.total === 'number'
          ? [{ description: row.description, quantity: Number(row.quantity ?? 1), unitPrice: Number(row.unitPrice ?? row.total), total: row.total }]
          : [];
      })
    : [];
}

/** Maps an invoice (+ its payment) to the API shape. */
export function toInvoiceDTO(invoice: Invoice & { payment: Payment }): InvoiceDTO {
  return {
    id: invoice.id,
    number: invoice.number,
    purpose: invoice.purpose,
    purposeLabel: PURPOSE_LABELS[invoice.purpose],
    referenceId: invoice.referenceId,
    lineItems: lineItemsOf(invoice),
    subtotal: invoice.subtotal,
    discount: invoice.discount,
    total: invoice.total,
    currency: 'PKR',
    issuedAt: invoice.issuedAt.toISOString(),
    payment: {
      id: invoice.payment.id,
      ref: invoice.payment.ref,
      method: invoice.payment.method,
      methodLabel: METHOD_LABELS[invoice.payment.method],
      paidAt: invoice.payment.paidAt?.toISOString() ?? null,
      status: invoice.payment.status,
      refundedAmount: invoice.payment.refundedAmount,
    },
  };
}

const karachiDate = new Intl.DateTimeFormat('en-PK', { timeZone: 'Asia/Karachi', day: 'numeric', month: 'long', year: 'numeric' });
const karachiDateTime = new Intl.DateTimeFormat('en-PK', { timeZone: 'Asia/Karachi', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** "ali.khan@example.com" → "a***@example.com" (invoices never print full contact details). */
function shortMaskEmail(email: string): string {
  const at = email.indexOf('@');
  return at <= 0 ? '***' : `${email[0]}***${email.slice(at)}`;
}

/** Printable invoice page. */
export function renderInvoiceHtml(input: {
  invoice: Invoice & { payment: Payment };
  payer: Pick<User, 'name' | 'email' | 'phone'>;
  issuer: InvoiceIssuerDTO;
  nonce: { script: string; style: string };
}): string {
  const { invoice, payer, issuer, nonce } = input;
  const payment = invoice.payment;
  const items = lineItemsOf(invoice);
  const method = METHOD_LABELS[payment.method];
  const contact = [payer.email ? shortMaskEmail(payer.email) : null, payer.phone ? maskPhone(payer.phone) : null].filter(Boolean).join(' · ');
  const refundNote =
    payment.refundedAmount > 0
      ? html`<div class="row"><span class="label">Refunded</span><span class="amount">-${rupees(payment.refundedAmount)}</span></div>`
      : '';
  const body = html`
<div class="card">
  <h1>Invoice</h1>
  <p class="small">${invoice.number} · Issued ${karachiDate.format(invoice.issuedAt)}</p>
  <p class="overline">Issued by</p>
  <p>${issuer.legalName}${issuer.address ? html`<br><span class="small">${issuer.address}</span>` : ''}${issuer.ntn ? html`<br><span class="small">NTN ${issuer.ntn}</span>` : ''}</p>
  <p class="overline">Billed to</p>
  <p>${payer.name ?? 'Poday Wala customer'}${contact ? html`<br><span class="small">${contact}</span>` : ''}</p>
  <p class="overline">${PURPOSE_LABELS[invoice.purpose]}</p>
  <table>
    <thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Total</th></tr></thead>
    <tbody>${items.map((item) => html`<tr><td>${item.description}</td><td class="num">${item.quantity}</td><td class="num">${rupees(item.unitPrice)}</td><td class="num">${rupees(item.total)}</td></tr>`)}</tbody>
  </table>
  <div class="row"><span class="label">Subtotal</span><span>${rupees(invoice.subtotal)}</span></div>
  ${invoice.discount > 0 ? html`<div class="row"><span class="label">Discount</span><span>-${rupees(invoice.discount)}</span></div>` : ''}
  <div class="row"><span class="label">Total paid</span><span class="amount">${rupees(invoice.total)}</span></div>
  ${refundNote}
  <p class="overline">Payment</p>
  <p>Paid digitally via ${method}${payment.paidAt ? ` on ${karachiDateTime.format(payment.paidAt)}` : ''}.</p>
  <p class="small">Payment reference ${payment.ref}${payment.providerTxnId ? ` · Provider reference ${payment.providerTxnId}` : ''}</p>
  ${payment.isSimulated ? html`<div class="test">TEST MODE - this invoice belongs to a simulated payment. No money was collected.</div>` : ''}
  <p class="small">All amounts are in Pakistani Rupees (PKR). Poday Wala accepts digital payments only.</p>
  <button class="btn no-print" id="print" type="button">Print or save as PDF</button>
</div>
<script nonce="${nonce.script}">document.getElementById('print').addEventListener('click',function(){window.print()});</script>`;
  return layout({ title: `Invoice ${invoice.number}`, nonce, body: rawHtml(body.value) });
}
