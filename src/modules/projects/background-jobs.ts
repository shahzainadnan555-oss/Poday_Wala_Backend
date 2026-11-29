/**
 * Projects - periodic jobs (registered at import time by ./register.ts; started by src/server.ts).
 * OWNER: PROJECTS. Jobs never run in tests; each run holds a PostgreSQL advisory lock (one instance at a time).
 */
import { registerJob } from '../../lib/jobs';
import { createDueRecurringCycles, expireStaleInvites, sendApprovalReminders } from './maintenance.service';
import { expireDueQuotations } from './quotations.service';

const MINUTE = 60_000;

/** Job names (for runJobOnce in tests / diagnostics). */
export const PROJECT_JOBS = {
  expireQuotations: 'projects.expireQuotations',
  expireInvites: 'projects.expireInvites',
  recurringCycles: 'projects.recurringCycles',
  approvalReminders: 'projects.approvalReminders',
} as const;

registerJob(PROJECT_JOBS.expireQuotations, 15 * MINUTE, async ({ log }) => {
  const count = await expireDueQuotations();
  if (count) log.info({ count }, 'Quotations expired');
});

registerJob(PROJECT_JOBS.expireInvites, 60 * MINUTE, async ({ log }) => {
  const count = await expireStaleInvites();
  if (count) log.info({ count }, 'Project invites expired');
});

registerJob(PROJECT_JOBS.recurringCycles, 30 * MINUTE, async ({ log }) => {
  const count = await createDueRecurringCycles();
  if (count) log.info({ count }, 'Recurring maintenance cycles created');
});

registerJob(PROJECT_JOBS.approvalReminders, 60 * MINUTE, async ({ log }) => {
  const count = await sendApprovalReminders();
  if (count) log.info({ count }, 'Completion approval reminders sent');
});
