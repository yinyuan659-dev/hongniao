/**
 * Pay tickets: a random string, valid for 10 minutes, that lets a browser WITHOUT the account's login create one kind of order
 * for that account (the page is /#/pay/go?t=<ticket>, web pages/Pay.tsx). Kept in Redis under pay:tk:<ticket>.
 * No database, no network here: only the format, so that both pay.service.ts and kyc/recover.service.ts can use it without
 * importing each other.
 *
 * What the Redis value says:
 *   "<userId>"                 a top-up of any of the usual amounts (the old format; tickets issued before still work)
 *   "<userId>:thanks"          a thank-you payment by that account
 *   "<userId>:recover:<yuan>"  (2026-12-14) a top-up of exactly <yuan> for an account somebody is trying to get back with a face
 *                              check and whose beans do not cover the fee (kyc/recover.service.ts). The person paying has NOT
 *                              proven to be the owner yet, so such a ticket shows nothing about the account and can only add beans.
 */
export const TICKET_SEC = 600;
export type TicketFor = 'topup' | 'thanks' | 'recover';
export const ticketKey = (t: string) => `pay:tk:${t}`;
export const isTicket = (t: unknown): t is string => typeof t === 'string' && /^[0-9a-f]{48}$/.test(t);

export interface TicketValue { userId: bigint; purpose: TicketFor; /** recover tickets: the one amount that may be paid */ yuan?: number }

export function ticketValue(userId: bigint, purpose: TicketFor, yuan?: number): string {
  if (purpose === 'thanks') return `${userId}:thanks`;
  if (purpose === 'recover') {
    if (!Number.isInteger(yuan) || yuan! < 1 || yuan! > 999) throw new Error('bad recover ticket amount');
    return `${userId}:recover:${yuan}`;
  }
  return userId.toString();
}

export function parseTicketValue(v: string | null | undefined): TicketValue | null {
  const m = v ? /^(\d{1,19})(?::(thanks)|:(recover):([1-9]\d{0,2}))?$/.exec(v) : null;
  if (!m) return null;
  if (m[3]) return { userId: BigInt(m[1]), purpose: 'recover', yuan: Number(m[4]) };
  return { userId: BigInt(m[1]), purpose: m[2] ? 'thanks' : 'topup' };
}

/** Whole yuan to top up so that an account certainly covers a fee given in micro-yuan (1 yuan = 1 bean = 1,000,000), at least 1 */
export const yuanToCover = (feeMicro: number): number => Math.max(1, Math.ceil(feeMicro / 1_000_000));
