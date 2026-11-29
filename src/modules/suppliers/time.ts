/**
 * Asia/Karachi calendar helpers for reports - OWNER: COMMERCE. Dates are stored in UTC; days and months
 * in reports follow Pakistan time.
 */
import { TZDate } from '@date-fns/tz';

/** The app's display time zone. */
export const KARACHI_TZ = 'Asia/Karachi';

const dateKeyFormat = new Intl.DateTimeFormat('en-CA', { timeZone: KARACHI_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

/** "2026-11-21" - the Karachi calendar date of `date`. */
export function karachiDateKey(date: Date): string {
  return dateKeyFormat.format(date);
}

/** "2026-11" - the Karachi calendar month of `date`. */
export function karachiMonthKey(date: Date): string {
  return karachiDateKey(date).slice(0, 7);
}

/** UTC instant of 00:00 Karachi time on the given calendar date ("YYYY-MM-DD"). */
export function karachiStartOfDateKey(key: string): Date {
  const [year, month, day] = key.split('-').map(Number) as [number, number, number];
  return new Date(new TZDate(year, month - 1, day, KARACHI_TZ).getTime());
}

/** UTC instant of 00:00 Karachi time on the day of `date`. */
export function karachiDayStart(date: Date): Date {
  return karachiStartOfDateKey(karachiDateKey(date));
}

/** UTC instant of 00:00 Karachi time on the first day of the month of `date`. */
export function karachiMonthStart(date: Date): Date {
  return karachiStartOfDateKey(`${karachiMonthKey(date)}-01`);
}

/** Adds whole calendar days in Karachi time. */
export function addKarachiDays(date: Date, days: number): Date {
  const local = new TZDate(date.getTime(), KARACHI_TZ);
  local.setDate(local.getDate() + days);
  return new Date(local.getTime());
}

/** Adds whole calendar months in Karachi time (to a month start). */
export function addKarachiMonths(monthStart: Date, months: number): Date {
  const local = new TZDate(monthStart.getTime(), KARACHI_TZ);
  local.setMonth(local.getMonth() + months);
  return new Date(local.getTime());
}
