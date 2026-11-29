/**
 * Support test helpers (single-vendor): a customer's service request quoted by the house team (staff), accepted,
 * optionally paid and started - through the real services, no seller routes.
 */
import type { User } from '../../src/lib/db';
import { parseWith } from '../../src/lib/http';
import { flushAfterCommitTasks } from '../../src/modules/projects/deferred';
import { startHouseJob } from '../../src/modules/projects/bookings.service';
import { submitHouseQuotation } from '../../src/modules/projects/quotations.service';
import { quotationInputSchema } from '../../src/modules/projects/schemas';
import { createStaff } from '../admin/helpers';
import { accept, payViaRegistry, quotationBody, submittedProject, type Api } from '../projects/helpers';

/** PROJECTS staff member who prepares quotations and runs jobs. */
export async function projectsStaff(): Promise<User> {
  return createStaff(['PROJECTS']);
}

/** Submitted request → house quotation (80,000 PKR, full upfront) → accepted booking (AWAITING_PAYMENT). */
export async function acceptedHouseBooking(api: Api, customer: User, staff: User): Promise<{ projectId: string; bookingId: string }> {
  const project = await submittedProject(api, customer);
  const quotation = await submitHouseQuotation(staff.id, project.id, parseWith(quotationInputSchema, quotationBody()));
  const accepted = await accept(api, customer, quotation.id);
  await flushAfterCommitTasks();
  return { projectId: project.id, bookingId: accepted.booking.id };
}

/** Pays the booking and starts the work as staff (booking IN_PROGRESS). Returns the payment. */
export async function payAndStart(bookingId: string, customer: User, staff: User) {
  const payment = await payViaRegistry('BOOKING', bookingId, customer.id);
  await startHouseJob({ id: staff.id, roles: staff.roles, adminPermissions: staff.adminPermissions }, bookingId);
  await flushAfterCommitTasks();
  return payment;
}
