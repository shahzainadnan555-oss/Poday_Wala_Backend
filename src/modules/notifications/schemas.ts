/**
 * Notification request schemas (zod) - OWNER: ENGAGEMENT.
 */
import { z } from 'zod';

import { NotificationCategory } from '../../lib/db';
import { pageQuerySchema, zQueryBoolean } from '../../lib/http';

export const notificationCategorySchema = z.enum(NotificationCategory);

/** GET /notifications?unreadOnly=&category=&page=&pageSize= */
export const listNotificationsQuery = pageQuerySchema.extend({
  unreadOnly: zQueryBoolean.optional(),
  category: notificationCategorySchema.optional(),
});

/** POST /notifications/read-all { category? } */
export const readAllBody = z.object({
  category: notificationCategorySchema.optional(),
});

/** PUT /notifications/preferences { categories: [{ category, push?, email?, sms?, inApp? }] } */
export const updatePreferencesBody = z.object({
  categories: z
    .array(
      z.object({
        category: notificationCategorySchema,
        push: z.boolean().optional(),
        email: z.boolean().optional(),
        sms: z.boolean().optional(),
        inApp: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(Object.keys(NotificationCategory).length)
    .refine((items) => new Set(items.map((item) => item.category)).size === items.length, { message: 'Each category can appear only once.' }),
});
