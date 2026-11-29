/**
 * Auth helpers: real sessions through src/lib/auth/tokens.ts (no shortcuts).
 *
 *   const headers = await authHeaders(user);
 *   await app.inject({ method: 'GET', url: '/api/v1/me', headers });
 */
import { issueSession, type IssuedSession } from '../../src/lib/auth/tokens';
import type { Role, UserStatus } from '../../src/lib/db';

type SessionSubject = { id: string; roles: Role[]; status?: UserStatus };

/** Creates a real session for `user` and returns its tokens. */
export async function signIn(user: SessionSubject): Promise<IssuedSession> {
  return issueSession({ id: user.id, roles: user.roles }, { userAgent: 'vitest', ip: '127.0.0.1', platform: 'test' });
}

/** `{ authorization: 'Bearer <accessToken>' }` for a fresh real session of `user`. */
export async function authHeaders(user: SessionSubject): Promise<{ authorization: string }> {
  const session = await signIn(user);
  return { authorization: `Bearer ${session.tokens.accessToken}` };
}
