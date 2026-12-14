/**
 * Marriage confirmation, thank-you payments ("谢媒") and referral rewards — the pure rules (no database, no network).
 * Tested by scripts/marry-try.ts. The flow the owner approved on 2026-12-12 is design/18-xiemei-flow.html.
 *
 * What was decided (all seven open points were approved as suggested):
 *   1. iPhone App: marriage confirmation and the congratulation page only, no way to pay there (Apple does not allow Alipay
 *      for this, nor pointing people elsewhere). Web and Android pay with Alipay.
 *   2. The reward is paid by hand: an administrator pays to the referrer's own payee QR code and marks it "sent".
 *   3. Once both confirmed, the two leave the recommendation pool (not recommended, get no recommendations, cannot be liked).
 *   4. A thank-you is 1–20000 yuan, whole yuan, as many times as the payer likes.
 *   5. "What the platform actually received" = paid − the payment channel's fee. The fee rate is an admin setting,
 *      one per channel (Alipay now, WeChat reserved), default 0.6%.
 *   6. The referrer sees amounts, not who paid.
 *   7. No marriage certificate. A confirmed marriage can only be undone by the platform; thank-you payments are not refunded.
 * Published earlier (web/public/welcome.html): the entry appears only after both confirmed; paying is voluntary and buys
 * nothing; the reward is a share (default 70%, per-referrer override) of what was received; one level only.
 */

export const THANKS_MIN_YUAN = 1;
export const THANKS_MAX_YUAN = 20_000;
/** Shortcuts shown on the thank-you page next to "enter an amount" */
export const THANKS_QUICK = [66, 188, 520, 888, 1888];
/** A claim nobody answered for this long is void (it can be started again) */
export const CLAIM_EXPIRE_DAYS = 30;
/** A reward marked "sent" that the referrer neither confirmed nor disputed counts as received after this long */
export const REWARD_AUTO_DONE_DAYS = 7;
/** Default channel fee in basis points (60 = 0.6%) */
export const DEFAULT_FEE_BP = 60;
export const DAY_MS = 86_400_000;

/**
 * pending   one side clicked "we got married", waiting for the other
 * confirmed both confirmed
 * denied    the other side said no
 * expired   nobody answered for CLAIM_EXPIRE_DAYS, or one of the two confirmed with someone else meanwhile
 * revoked   undone by the platform
 */
export type MarriageStatus = 'pending' | 'confirmed' | 'denied' | 'expired' | 'revoked';

/**
 * todo    to be paid out
 * sent    the administrator marked it as paid
 * done    the referrer confirmed (or REWARD_AUTO_DONE_DAYS passed)
 * dispute the referrer says nothing arrived — the platform has to look
 * hold    not to be paid for now (the referrer's account is banned / merged away), or put aside by an administrator
 */
export type RewardStatus = 'todo' | 'sent' | 'done' | 'dispute' | 'hold';
export const REWARD_STATUSES: RewardStatus[] = ['todo', 'sent', 'done', 'dispute', 'hold'];

/** One row per pair of people: "smaller id _ larger id" */
export function pairKey(a: bigint, b: bigint): string {
  return a < b ? `${a}_${b}` : `${b}_${a}`;
}

/** Whole yuan between the limits → fen; anything else → null */
export function thanksFen(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < THANKS_MIN_YUAN || n > THANKS_MAX_YUAN) return null;
  return n * 100;
}

/** A fee rate in basis points an administrator may set: 0–1000 (0%–10%), whole number */
export const validFeeBp = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1000;

/** Which fee applies to an order paid through this channel (pay_order.channel) */
export function feeBpOf(channel: string, bp: { alipay: number; wechat: number }): number {
  if (channel.startsWith('alipay')) return bp.alipay;
  if (channel.startsWith('wx') || channel.startsWith('wechat')) return bp.wechat;
  return 0;
}

/** The channel's fee on this amount, rounded to the nearest fen (half up) */
export function feeFen(amountFen: number, bp: number): number {
  return Math.floor((amountFen * bp + 5000) / 10_000);
}

/**
 * The referrer's reward for one thank-you: (paid − channel fee) × rate%, fractions of a fen dropped.
 * Everything in integers. Example: 1000.00 paid, 0.6% fee, 70% → fee 6.00, base 994.00, reward 695.80.
 */
export function rewardOf(amountFen: number, bp: number, ratePercent: number): { feeFen: number; baseFen: number; rewardFen: number } {
  const fee = feeFen(amountFen, bp);
  const base = Math.max(0, amountFen - fee);
  const rate = Number.isInteger(ratePercent) ? Math.min(100, Math.max(0, ratePercent)) : 0;
  return { feeFen: fee, baseFen: base, rewardFen: Math.floor((base * rate) / 100) };
}

/** Has a claim made at `claimedAt` run out */
export const claimExpired = (claimedAt: Date, now: Date): boolean => now.getTime() - claimedAt.getTime() > CLAIM_EXPIRE_DAYS * DAY_MS;
