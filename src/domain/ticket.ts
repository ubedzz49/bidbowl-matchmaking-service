import { createHmac } from 'node:crypto';

export const TICKET_TTL_MS = 3 * 60 * 60 * 1000;

export function signTicket(
  claims: { gameId: string; seat: number; userId: string },
  secret: string,
  now: number,
): string {
  const payload = Buffer.from(JSON.stringify({ ...claims, exp: now + TICKET_TTL_MS })).toString('base64url');
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
}
