/**
 * Push token DTO - OWNER: ENGAGEMENT. The full token is never echoed back (anyone holding it could push
 * to the device while enhanced push security is off); a short preview is enough for diagnostics.
 */
import type { PushToken } from '../../lib/db';

export interface PushTokenDTO {
  id: string;
  platform: string;
  deviceId: string | null;
  active: boolean;
  /** e.g. "ExponentPushToken[abc1…xyz9]". */
  tokenPreview: string;
  lastSeenAt: string;
  createdAt: string;
}

/** "ExponentPushToken[abcdefghijkl]" → "ExponentPushToken[abcd…ijkl]". */
export function previewToken(token: string): string {
  const match = /^([A-Za-z]+)\[(.+)\]$/.exec(token);
  if (!match) return '…';
  const inner = match[2] ?? '';
  return inner.length <= 8 ? `${match[1]}[…]` : `${match[1]}[${inner.slice(0, 4)}…${inner.slice(-4)}]`;
}

export function toPushTokenDTO(row: Pick<PushToken, 'id' | 'platform' | 'deviceId' | 'active' | 'token' | 'lastSeenAt' | 'createdAt'>): PushTokenDTO {
  return {
    id: row.id,
    platform: row.platform,
    deviceId: row.deviceId,
    active: row.active,
    tokenPreview: previewToken(row.token),
    lastSeenAt: row.lastSeenAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}
