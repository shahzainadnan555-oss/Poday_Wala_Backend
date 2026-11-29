/**
 * Notification templates catalogue - OWNER: ENGAGEMENT.
 *
 *   await notifyTemplate('QUOTATION_RECEIVED', customerId, { projectId, projectTitle, quotationId, total });
 *
 * Single-vendor: customer copy says "Poday Wala" / "your Poday Wala team"; staff notices (NEW_SERVICE_REQUEST,
 * QUOTATION_ACCEPTED, NEW_ORDER, …) open the admin app (/admin/...).
 *
 * Each template fixes the type's preference category, push priority, the optional critical channels
 * (email / SMS) and the deep-link route (an app route of ARCHITECTURE.md §8, always starting with "/").
 * The same channel policy also applies when another module calls notify() directly with a catalogued
 * `type` (e.g. PAYMENT_SUCCEEDED), so critical events reach email/SMS without changing the callers.
 *
 * Channel rules (see ./service.ts):
 *   - in-app: always stored unless the user turned in-app off for the category (ACCOUNT: always stored);
 *   - push: per category preference (default on), to the user's active Expo push tokens;
 *   - email: only for templates marked `email` and categories that support email, to a VERIFIED address,
 *     when the category's email preference is on (ACCOUNT email cannot be turned off);
 *   - SMS: only for templates marked `sms` (transactional, never promotional - PTA rules), to a VERIFIED
 *     mobile number, when the user opted in for the category (default off) and the owner setting
 *     `notifications.smsEnabled` is true.
 * Push titles/bodies are visible on lock screens and pass through Expo: never put secrets, OTPs or
 * payment-account details in them (docs/integrations/messaging.md §4.2).
 */
import type { NotificationCategory } from '../../lib/db';
import { formatPKR } from '../../lib/money';

/** Expo push priority: high for time-sensitive events (payments, quotations, bookings). */
export type PushPriority = 'high' | 'normal';

/** Channels of a preference category. */
export interface ChannelFlags {
  push: boolean;
  email: boolean;
  sms: boolean;
  inApp: boolean;
}

/** A rendered notification. */
export interface RenderedNotification {
  title: string;
  body: string;
  /** In-app route (starts with "/"), or null when there is nothing to open. */
  route: string | null;
  /** Extra JSON-serialisable context (ids) stored in Notification.data next to `route`. */
  data?: Record<string, unknown>;
}

/** A catalogued notification type. */
export interface NotificationTemplate<P> {
  category: NotificationCategory;
  /** Default: the category's priority. */
  priority?: PushPriority;
  /** Critical event: also email the user (if the category supports email and the preference allows). */
  email?: boolean;
  /** Critical transactional event: also SMS users who opted in for the category. */
  sms?: boolean;
  /** Who receives it and when (documentation). */
  description: string;
  render(params: P): RenderedNotification;
}

function template<P>(definition: NotificationTemplate<P>): NotificationTemplate<P> {
  return definition;
}

/** Preference categories: labels for the settings screen, supported and locked channels. */
export const CATEGORY_INFO: Record<
  NotificationCategory,
  { label: string; description: string; supported: ChannelFlags; locked: ChannelFlags; priority: PushPriority; sortOrder: number }
> = {
  ACCOUNT: {
    label: 'Account & security',
    description: 'Sign-in alerts and changes to your account. In-app and email notices cannot be turned off.',
    supported: { push: true, email: true, sms: false, inApp: true },
    locked: { push: false, email: true, sms: false, inApp: true },
    priority: 'high',
    sortOrder: 1,
  },
  PROJECTS: {
    label: 'Projects & bookings',
    description: 'Quotations, bookings, work progress and messages about your projects.',
    supported: { push: true, email: true, sms: true, inApp: true },
    locked: { push: false, email: false, sms: false, inApp: false },
    priority: 'high',
    sortOrder: 2,
  },
  ORDERS: {
    label: 'Orders & deliveries',
    description: 'Order confirmations, delivery updates and cancellations.',
    supported: { push: true, email: true, sms: true, inApp: true },
    locked: { push: false, email: false, sms: false, inApp: false },
    priority: 'high',
    sortOrder: 3,
  },
  PAYMENTS: {
    label: 'Payments & refunds',
    description: 'Payment results and refunds.',
    supported: { push: true, email: true, sms: true, inApp: true },
    locked: { push: false, email: false, sms: false, inApp: false },
    priority: 'high',
    sortOrder: 4,
  },
  AI: {
    label: 'AI garden designer',
    description: 'Updates about your AI design concepts.',
    supported: { push: true, email: false, sms: false, inApp: true },
    locked: { push: false, email: false, sms: false, inApp: false },
    priority: 'normal',
    sortOrder: 5,
  },
  PROMOTIONS: {
    label: 'Offers & news',
    description: 'Offers, new features and reminders about items left in your cart. Never sent by SMS.',
    supported: { push: true, email: false, sms: false, inApp: true },
    locked: { push: false, email: false, sms: false, inApp: false },
    priority: 'normal',
    sortOrder: 6,
  },
};

/** Every preference category in display order. */
export const NOTIFICATION_CATEGORIES = (Object.keys(CATEGORY_INFO) as NotificationCategory[]).sort(
  (a, b) => CATEGORY_INFO[a].sortOrder - CATEGORY_INFO[b].sortOrder,
);

// ---------------------------------------------------------------------------------------------------
// Copy helpers
// ---------------------------------------------------------------------------------------------------

/** "Front lawn makeover" → “Front lawn makeover” clipped to 60 characters. */
function quoted(text: string): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  return `"${clean.length > 60 ? `${clean.slice(0, 57)}...` : clean}"`;
}

const karachiDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', day: 'numeric', month: 'short', year: 'numeric' });

/** ISO date → "24 Nov 2026" (Asia/Karachi). */
function dateText(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? 'the agreed date' : karachiDate.format(date);
}

// ---------------------------------------------------------------------------------------------------
// Catalogue
// ---------------------------------------------------------------------------------------------------

export const NOTIFICATION_TEMPLATES = {
  // ----- PROJECTS: customer (Poday Wala's own team does every job) -----
  SERVICE_REQUEST_RECEIVED: template<{ projectId: string; projectTitle: string; targetHours?: number | null }>({
    category: 'PROJECTS',
    description: 'Customer: the service request was sent to Poday Wala; our team is preparing the quotation.',
    render: ({ projectId, projectTitle, targetHours }) => ({
      title: 'Request received',
      body: `Poday Wala received ${quoted(projectTitle)}. Our team will prepare your quotation${targetHours ? `, usually within ${targetHours} hours` : ''}.`,
      route: `/project/${projectId}`,
      data: { projectId },
    }),
  }),
  SITE_VISIT_SCHEDULED: template<{ projectId: string; projectTitle: string; visitAt: string }>({
    category: 'PROJECTS',
    email: true,
    description: 'Customer: Poday Wala scheduled a site visit before quoting.',
    render: ({ projectId, projectTitle, visitAt }) => ({
      title: 'Site visit scheduled',
      body: `Our team will visit the site for ${quoted(projectTitle)} on ${dateText(visitAt)}.`,
      route: `/project/${projectId}`,
      data: { projectId },
    }),
  }),
  REQUEST_DECLINED: template<{ projectId: string; projectTitle: string; reason?: string | null }>({
    category: 'PROJECTS',
    email: true,
    description: 'Customer: Poday Wala cannot take on the request (the project is cancelled with the reason).',
    render: ({ projectId, projectTitle, reason }) => ({
      title: 'We could not take this request',
      body: `Sorry, Poday Wala can't take on ${quoted(projectTitle)} right now.${reason ? ` ${reason.trim()}` : ''}`,
      route: `/project/${projectId}`,
      data: { projectId },
    }),
  }),
  QUOTATION_RECEIVED: template<{ projectId: string; projectTitle: string; quotationId: string; total?: number | null }>({
    category: 'PROJECTS',
    email: true,
    description: 'Customer: Poday Wala sent the quotation.',
    render: ({ projectId, projectTitle, quotationId, total }) => ({
      title: 'Your quotation is ready',
      body: `Poday Wala sent your quotation${total ? ` of ${formatPKR(total)}` : ''} for ${quoted(projectTitle)}.`,
      route: `/quotation/${quotationId}`,
      data: { projectId, quotationId },
    }),
  }),
  QUOTATION_REVISED: template<{ quotationId: string; projectTitle: string }>({
    category: 'PROJECTS',
    description: 'Customer: Poday Wala revised the quotation.',
    render: ({ quotationId, projectTitle }) => ({
      title: 'Quotation updated',
      body: `Poday Wala updated your quotation for ${quoted(projectTitle)}.`,
      route: `/quotation/${quotationId}`,
      data: { quotationId },
    }),
  }),
  QUOTATION_WITHDRAWN: template<{ projectId: string; projectTitle: string }>({
    category: 'PROJECTS',
    description: 'Customer: Poday Wala withdrew the quotation.',
    render: ({ projectId, projectTitle }) => ({
      title: 'Quotation withdrawn',
      body: `Poday Wala withdrew the quotation for ${quoted(projectTitle)}. Our team will be in touch.`,
      route: `/project/${projectId}`,
      data: { projectId },
    }),
  }),
  BOOKING_SCHEDULED: template<{ bookingId: string; projectTitle: string; startsAt: string }>({
    category: 'PROJECTS',
    description: 'Customer: Poday Wala scheduled (or rescheduled) the work.',
    render: ({ bookingId, projectTitle, startsAt }) => ({
      title: 'Work scheduled',
      body: `Your Poday Wala team will start ${quoted(projectTitle)} on ${dateText(startsAt)}.`,
      route: `/booking/${bookingId}`,
      data: { bookingId },
    }),
  }),
  TEAM_ASSIGNED: template<{ bookingId: string; projectTitle: string; leadFirstName?: string | null }>({
    category: 'PROJECTS',
    description: 'Customer: Poday Wala assigned the team (and team lead) for the job.',
    render: ({ bookingId, projectTitle, leadFirstName }) => ({
      title: 'Your team is assigned',
      body: leadFirstName
        ? `Your team lead for ${quoted(projectTitle)} is ${leadFirstName.trim()}.`
        : `Poday Wala assigned the team for ${quoted(projectTitle)}.`,
      route: `/booking/${bookingId}`,
      data: { bookingId },
    }),
  }),
  JOB_STARTED: template<{ bookingId: string; projectTitle: string }>({
    category: 'PROJECTS',
    description: 'Customer: the Poday Wala team started the work.',
    render: ({ bookingId, projectTitle }) => ({
      title: 'Work started',
      body: `Your Poday Wala team has started ${quoted(projectTitle)}. You can follow progress updates in the app.`,
      route: `/booking/${bookingId}`,
      data: { bookingId },
    }),
  }),
  PROGRESS_UPDATE: template<{ bookingId: string; projectTitle: string }>({
    category: 'PROJECTS',
    priority: 'normal',
    description: 'Customer: the Poday Wala team posted a progress update.',
    render: ({ bookingId, projectTitle }) => ({
      title: 'New progress update',
      body: `Your Poday Wala team posted an update on ${quoted(projectTitle)}.`,
      route: `/booking/${bookingId}`,
      data: { bookingId },
    }),
  }),
  MILESTONE_SUBMITTED: template<{ bookingId: string; milestoneTitle: string }>({
    category: 'PROJECTS',
    description: 'Customer: a milestone is ready for approval.',
    render: ({ bookingId, milestoneTitle }) => ({
      title: 'Milestone ready for approval',
      body: `Your Poday Wala team finished ${quoted(milestoneTitle)}. Please check the work and approve it.`,
      route: `/booking/${bookingId}`,
      data: { bookingId },
    }),
  }),
  MILESTONE_PAYMENT_DUE: template<{ bookingId: string; milestoneTitle: string; amount: number }>({
    category: 'PROJECTS',
    email: true,
    description: 'Customer: the next milestone must be paid (digitally) before work continues.',
    render: ({ bookingId, milestoneTitle, amount }) => ({
      title: 'Milestone payment due',
      body: `${formatPKR(amount)} is due for ${quoted(milestoneTitle)}. Pay digitally in the app to continue the work.`,
      route: `/booking/${bookingId}`,
      data: { bookingId },
    }),
  }),
  JOB_COMPLETED: template<{ bookingId: string; projectTitle: string }>({
    category: 'PROJECTS',
    email: true,
    description: 'Customer: the Poday Wala team marked the work complete; approval needed.',
    render: ({ bookingId, projectTitle }) => ({
      title: 'Work completed - please review',
      body: `Your Poday Wala team marked ${quoted(projectTitle)} as complete. Please check the work and approve it.`,
      route: `/booking/${bookingId}`,
      data: { bookingId },
    }),
  }),
  BOOKING_CANCELLED: template<{ bookingId: string; projectTitle: string; audience: 'CUSTOMER' | 'STAFF'; reason?: string | null }>({
    category: 'PROJECTS',
    email: true,
    sms: true,
    description: 'Customer or staff: a booking was cancelled.',
    render: ({ bookingId, projectTitle, audience, reason }) => ({
      title: 'Booking cancelled',
      body: `The booking for ${quoted(projectTitle)} was cancelled.${reason ? ` Reason: ${reason.trim()}` : ''}`,
      route: audience === 'STAFF' ? `/admin/jobs/${bookingId}` : `/booking/${bookingId}`,
      data: { bookingId },
    }),
  }),
  REVIEW_PROMPT: template<{ bookingId: string }>({
    category: 'PROJECTS',
    priority: 'normal',
    description: "Customer: invitation to review Poday Wala's service for a completed booking.",
    render: ({ bookingId }) => ({
      title: 'How did it go?',
      body: "Rate Poday Wala's service and tell us how your team did.",
      route: `/review/new?bookingId=${bookingId}`,
      data: { bookingId },
    }),
  }),
  NEW_MESSAGE: template<{ conversationId: string; senderName: string }>({
    category: 'PROJECTS',
    description: 'Customer or staff: a new chat message (the message text is never sent in the notification).',
    render: ({ conversationId, senderName }) => ({
      title: `New message from ${senderName}`,
      body: 'Open the chat to read and reply.',
      route: `/chat/${conversationId}`,
      data: { conversationId },
    }),
  }),

  // ----- PROJECTS: staff (admin app) -----
  NEW_SERVICE_REQUEST: template<{ projectId: string; projectTitle: string; placeName: string }>({
    category: 'PROJECTS',
    email: true,
    description: 'Staff (PROJECTS): a customer submitted a service request to quote.',
    render: ({ projectId, projectTitle, placeName }) => ({
      title: 'New service request',
      body: `A customer in ${placeName} needs ${quoted(projectTitle)}. Prepare the quotation.`,
      route: `/admin/requests/${projectId}`,
      data: { projectId },
    }),
  }),
  JOB_ASSIGNED: template<{ bookingId: string; projectTitle: string; startsAt?: string | null }>({
    category: 'PROJECTS',
    description: 'Staff or field team: you were assigned to a job.',
    render: ({ bookingId, projectTitle, startsAt }) => ({
      title: 'New job assigned',
      body: `You are on the team for ${quoted(projectTitle)}${startsAt ? `, starting ${dateText(startsAt)}` : ''}.`,
      route: `/admin/jobs/${bookingId}`,
      data: { bookingId },
    }),
  }),
  QUOTATION_ACCEPTED: template<{ bookingId: string; projectTitle: string }>({
    category: 'PROJECTS',
    email: true,
    sms: true,
    description: 'Staff (PROJECTS): the customer accepted the quotation (payment follows).',
    render: ({ bookingId, projectTitle }) => ({
      title: 'Quotation accepted',
      body: `The customer accepted the quotation for ${quoted(projectTitle)}. We will tell you as soon as they pay.`,
      route: `/admin/jobs/${bookingId}`,
      data: { bookingId },
    }),
  }),
  QUOTATION_REJECTED: template<{ projectId: string; projectTitle: string }>({
    category: 'PROJECTS',
    priority: 'normal',
    description: 'Staff (PROJECTS): the customer declined the quotation.',
    render: ({ projectId, projectTitle }) => ({
      title: 'Quotation declined',
      body: `The customer declined the quotation for ${quoted(projectTitle)}. Check their reason and revise it.`,
      route: `/admin/requests/${projectId}`,
      data: { projectId },
    }),
  }),
  QUOTATION_EXPIRED: template<{ projectId: string; projectTitle: string }>({
    category: 'PROJECTS',
    priority: 'normal',
    description: 'Staff (PROJECTS): a quotation passed its validity date.',
    render: ({ projectId, projectTitle }) => ({
      title: 'Quotation expired',
      body: `The quotation for ${quoted(projectTitle)} has expired.`,
      route: `/admin/requests/${projectId}`,
      data: { projectId },
    }),
  }),
  BOOKING_PAYMENT_RECEIVED: template<{ bookingId: string; projectTitle: string }>({
    category: 'PROJECTS',
    email: true,
    sms: true,
    description: 'Staff (PROJECTS): the customer paid digitally; the job can be scheduled.',
    render: ({ bookingId, projectTitle }) => ({
      title: 'Customer paid - schedule the job',
      body: `The customer paid for ${quoted(projectTitle)}. Agree a start date, schedule the work and assign the team.`,
      route: `/admin/jobs/${bookingId}`,
      data: { bookingId },
    }),
  }),
  CHANGES_REQUESTED: template<{ bookingId: string; projectTitle: string }>({
    category: 'PROJECTS',
    description: 'Staff (PROJECTS): the customer asked for changes before approving.',
    render: ({ bookingId, projectTitle }) => ({
      title: 'Changes requested',
      body: `The customer asked for changes on ${quoted(projectTitle)}.`,
      route: `/admin/jobs/${bookingId}`,
      data: { bookingId },
    }),
  }),
  MILESTONE_APPROVED: template<{ bookingId: string; milestoneTitle: string }>({
    category: 'PROJECTS',
    description: 'Staff (PROJECTS): the customer approved a milestone.',
    render: ({ bookingId, milestoneTitle }) => ({
      title: 'Milestone approved',
      body: `The customer approved ${quoted(milestoneTitle)}.`,
      route: `/admin/jobs/${bookingId}`,
      data: { bookingId },
    }),
  }),
  COMPLETION_APPROVED: template<{ bookingId: string; projectTitle: string }>({
    category: 'PROJECTS',
    description: 'Staff (PROJECTS): the customer approved the completed job.',
    render: ({ bookingId, projectTitle }) => ({
      title: 'Job completed',
      body: `The customer approved the work on ${quoted(projectTitle)}. Well done!`,
      route: `/admin/jobs/${bookingId}`,
      data: { bookingId },
    }),
  }),

  // ----- ORDERS: customer -----
  ORDER_CONFIRMED: template<{ orderId: string; orderRef: string }>({
    category: 'ORDERS',
    description: 'Customer: Poday Wala confirmed the order.',
    render: ({ orderId, orderRef }) => ({
      title: 'Order confirmed',
      body: `Poday Wala confirmed your order ${orderRef}.`,
      route: `/order/${orderId}`,
      data: { orderId },
    }),
  }),
  ORDER_OUT_FOR_DELIVERY: template<{ orderId: string; orderRef: string }>({
    category: 'ORDERS',
    description: 'Customer: the order is on its way.',
    render: ({ orderId, orderRef }) => ({
      title: 'Out for delivery',
      body: `Your order ${orderRef} is out for delivery.`,
      route: `/order/${orderId}`,
      data: { orderId },
    }),
  }),
  ORDER_DELIVERED: template<{ orderId: string; orderRef: string }>({
    category: 'ORDERS',
    description: 'Customer: Poday Wala marked the order delivered; confirmation requested.',
    render: ({ orderId, orderRef }) => ({
      title: 'Order delivered',
      body: `Poday Wala delivered your order ${orderRef}. Please confirm you received everything.`,
      route: `/order/${orderId}`,
      data: { orderId },
    }),
  }),
  ORDER_CANCELLED: template<{ orderId: string; orderRef: string; reason: string; refundAmount?: number | null }>({
    category: 'ORDERS',
    email: true,
    sms: true,
    description: 'Customer: Poday Wala cancelled the order (paid orders are refunded).',
    render: ({ orderId, orderRef, reason, refundAmount }) => ({
      title: 'Order cancelled',
      body: `Poday Wala cancelled your order ${orderRef}: ${reason.trim()}${refundAmount ? ` A full refund of ${formatPKR(refundAmount)} has been requested.` : ''}`,
      route: `/order/${orderId}`,
      data: { orderId },
    }),
  }),
  ORDER_REFUND_PENDING: template<{ orderGroupId: string; route: string }>({
    category: 'ORDERS',
    email: true,
    description: 'Customer: a paid order could not be completed and a refund is pending.',
    render: ({ orderGroupId, route }) => ({
      title: 'Order could not be completed',
      body: 'Your payment was received but the order could not be completed. A full refund has been requested.',
      route,
      data: { orderGroupId },
    }),
  }),

  // ----- ORDERS: staff (admin app) -----
  NEW_ORDER: template<{ orderId: string; orderRef: string; total: number }>({
    category: 'ORDERS',
    email: true,
    sms: true,
    description: 'Staff (ORDERS): a new paid order to confirm.',
    render: ({ orderId, orderRef, total }) => ({
      title: 'New paid order',
      body: `Order ${orderRef} (${formatPKR(total)}) was paid digitally. Please confirm it.`,
      route: `/admin/orders/${orderId}`,
      data: { orderId },
    }),
  }),
  ORDER_CANCELLED_BY_CUSTOMER: template<{ orderId: string; orderRef: string }>({
    category: 'ORDERS',
    email: true,
    description: 'Staff (ORDERS): the customer cancelled an order.',
    render: ({ orderId, orderRef }) => ({
      title: 'Order cancelled by the customer',
      body: `The customer cancelled order ${orderRef}. Do not dispatch it.`,
      route: `/admin/orders/${orderId}`,
      data: { orderId },
    }),
  }),

  // ----- PAYMENTS -----
  PAYMENT_SUCCEEDED: template<{ paymentId: string; amount: number; methodLabel: string; description: string }>({
    category: 'PAYMENTS',
    email: true,
    sms: true,
    description: 'Payer: a payment was verified with the provider.',
    render: ({ paymentId, amount, methodLabel, description }) => ({
      title: 'Payment successful',
      body: `${formatPKR(amount)} paid digitally via ${methodLabel} for ${description}.`,
      route: `/pay/${paymentId}`,
      data: { paymentId },
    }),
  }),
  PAYMENT_FAILED: template<{ paymentId: string; description: string }>({
    category: 'PAYMENTS',
    description: 'Payer: the provider reported a failed payment.',
    render: ({ paymentId, description }) => ({
      title: 'Payment not completed',
      body: `Your payment for ${description} could not be completed. No money was taken by Poday Wala; you can try again.`,
      route: `/pay/${paymentId}`,
      data: { paymentId },
    }),
  }),
  REFUND_COMPLETED: template<{ paymentId: string; amount: number; description: string; refundRef: string }>({
    category: 'PAYMENTS',
    email: true,
    sms: true,
    description: 'Payer: a refund was completed.',
    render: ({ paymentId, amount, description, refundRef }) => ({
      title: 'Refund completed',
      body: `${formatPKR(amount)} has been refunded for ${description} (${refundRef}). Your bank or wallet may take a few working days to show it.`,
      route: `/pay/${paymentId}`,
      data: { paymentId },
    }),
  }),

  // ----- AI -----
  AI_DESIGN_READY: template<{ sessionId: string }>({
    category: 'AI',
    description: 'Customer: AI design concepts are ready (AI visual concepts, not construction drawings).',
    render: ({ sessionId }) => ({
      title: 'Your garden concepts are ready',
      body: 'Your AI design concepts are ready to view. They are visual ideas, not construction drawings.',
      route: `/design/${sessionId}`,
      data: { sessionId },
    }),
  }),
  AI_DESIGN_FAILED: template<{ sessionId: string }>({
    category: 'AI',
    description: 'Customer: an AI generation failed (credits are handled by the AI module).',
    render: ({ sessionId }) => ({
      title: 'We could not finish your design',
      body: 'Something went wrong while creating your design concept. Open the designer to try again.',
      route: `/design/${sessionId}`,
      data: { sessionId },
    }),
  }),

  // ----- PROMOTIONS -----
  CART_REMINDER: template<{ itemCount: number; firstItemName: string }>({
    category: 'PROMOTIONS',
    description:
      'Customer: products have been waiting in their cart for a while (notifications.cartReminders job; one reminder per cart state, never more than one a day).',
    render: ({ itemCount, firstItemName }) => {
      const name = firstItemName.trim().replace(/\s+/g, ' ');
      const shown = name.length > 50 ? `${name.slice(0, 47)}...` : name;
      const others = itemCount - 1;
      return {
        title: 'Still thinking it over?',
        body:
          others > 0
            ? `${shown} and ${others} other item${others === 1 ? '' : 's'} are waiting in your cart. Prices and stock can change, so check out when you're ready.`
            : `${shown} is waiting in your cart. Prices and stock can change, so check out when you're ready.`,
        route: '/cart',
        data: { itemCount },
      };
    },
  }),
} as const;

/** A catalogued notification type. */
export type NotificationTemplateType = keyof typeof NOTIFICATION_TEMPLATES;

/** Parameters of a catalogued type. */
export type TemplateParams<T extends NotificationTemplateType> = (typeof NOTIFICATION_TEMPLATES)[T] extends NotificationTemplate<infer P> ? P : never;

/** The template of `type`, if catalogued. */
export function templateFor(type: string): NotificationTemplate<never> | null {
  return Object.hasOwn(NOTIFICATION_TEMPLATES, type) ? (NOTIFICATION_TEMPLATES[type as NotificationTemplateType] as NotificationTemplate<never>) : null;
}

/** Renders a catalogued type with its parameters. */
export function renderTemplate<T extends NotificationTemplateType>(type: T, params: TemplateParams<T>): RenderedNotification & { category: NotificationCategory } {
  const definition = NOTIFICATION_TEMPLATES[type] as unknown as NotificationTemplate<TemplateParams<T>>;
  return { ...definition.render(params), category: definition.category };
}

/** Delivery policy of a notification type within a category. */
export interface ChannelPolicy {
  priority: PushPriority;
  email: boolean;
  sms: boolean;
}

/**
 * Channel policy for `type` (catalogued or not) in `category`. Uncatalogued types (and SECURITY_* alerts,
 * which the AUTH module already emails) get push + in-app only.
 */
export function channelPolicyFor(type: string, category: NotificationCategory): ChannelPolicy {
  const definition = templateFor(type);
  const info = CATEGORY_INFO[category];
  return {
    priority: definition?.priority ?? info.priority,
    email: Boolean(definition?.email) && info.supported.email,
    sms: Boolean(definition?.sms) && info.supported.sms,
  };
}

/** A safe in-app route: "/…" (not "//…", no scheme, no whitespace), max 300 characters. */
export function sanitizeRoute(route: unknown): string | null {
  if (typeof route !== 'string') return null;
  const value = route.trim();
  if (!value.startsWith('/') || value.startsWith('//') || value.length > 300 || /\s|\\/.test(value)) return null;
  return value;
}
