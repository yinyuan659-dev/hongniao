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

/**
 * Changed on 2026-12-14 (owner): the smallest thank-you is 520. THANKS_QUICK are the shortcuts on the web / Android page
 * (any whole amount from 520 up can still be typed there). In the iPhone App a thank-you is an App Store in-app purchase and
 * THANKS_IAP_YUAN are the ONLY amounts there (one consumable product per amount: com.wh.hongniang.thanks.<yuan>, see
 * pay/iap.rules.ts). They differ from the shortcuts because Apple only offers certain price points in CNY: the owner created
 * the five products in App Store Connect with these prices (2026-12-14), so this list has to match what exists there.
 */
export const THANKS_MIN_YUAN = 520;
export const THANKS_MAX_YUAN = 20_000;
export const THANKS_QUICK = [520, 1040, 1560, 2080, 10_000];
export const THANKS_IAP_YUAN = [520, 1048, 1599, 1999, 7499];
/**
 * TEMPORARY (owner, 2026-12-14): one more product in the iPhone App, 8 yuan (com.wh.hongniang.thanks.8), so that a real purchase
 * can be tried without paying 520. Every iPhone user sees it while it is here (the owner's choice); the owner will say when to
 * take it out — then empty this list and remove the product in App Store Connect. It is below THANKS_MIN_YUAN on purpose:
 * that limit is for amounts typed on the web / Android page, which this does not change.
 */
export const THANKS_IAP_TEST_YUAN = [8];
/** A claim nobody answered for this long is void (it can be started again) */
export const CLAIM_EXPIRE_DAYS = 30;
/** A withdrawal marked "sent" that the referrer neither confirmed nor disputed counts as received after this long */
export const WITHDRAW_AUTO_DONE_DAYS = 7;
/** Default channel fee in basis points (60 = 0.6%) for Alipay / WeChat */
export const DEFAULT_FEE_BP = 60;
/** Apple's commission on in-app purchases, in basis points. 30% unless the account is in Apple's small-business programme (15%); admin-settable. */
export const DEFAULT_APPLE_FEE_BP = 3000;
/**
 * How long a reward is frozen before the referrer can withdraw it (admin-settable). Apple purchases can be refunded by Apple
 * without asking us, and Apple pays out weeks later — so those wait much longer.
 */
export const DEFAULT_FREEZE_DAYS = { alipay: 7, apple: 60 };
/** The smallest amount a referrer can withdraw (yuan, admin-settable) */
export const DEFAULT_WITHDRAW_MIN_YUAN = 100;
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
 * A reward (2026-12-14: rewards are no longer paid one by one; the referrer withdraws what has come out of its freeze):
 * todo    earned; frozen until available_at, then withdrawable
 * taken   part of a withdrawal (withdraw_id says which); what happened to the money is on the withdrawal
 * hold    not to be paid for now (the referrer's account is banned / merged away, or put aside by an administrator)
 * void    will never be paid: the thank-you was refunded by Apple, or it was a sandbox (test) purchase
 */
export type RewardStatus = 'todo' | 'taken' | 'hold' | 'void';
export const REWARD_STATUSES: RewardStatus[] = ['todo', 'taken', 'hold', 'void'];

/**
 * A withdrawal: the referrer asked for everything withdrawable at that moment; an administrator pays it by hand.
 * pending  asked, not paid yet
 * sent     the administrator marked it as paid
 * done     the referrer confirmed (or WITHDRAW_AUTO_DONE_DAYS passed, or the platform settled it)
 * dispute  the referrer says nothing arrived
 * rejected turned down by the platform (its rewards are withdrawable again), or emptied by refunds
 */
export type WithdrawStatus = 'pending' | 'sent' | 'done' | 'dispute' | 'rejected';
export const WITHDRAW_STATUSES: WithdrawStatus[] = ['pending', 'sent', 'done', 'dispute', 'rejected'];
/** A withdrawal that is still going on: a referrer can have only one of these at a time */
export const WITHDRAW_OPEN: WithdrawStatus[] = ['pending', 'sent', 'dispute'];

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

/** A fee rate in basis points an administrator may set: a whole number from 0 to max (1000 = 10% for Alipay / WeChat, 5000 = 50% for Apple) */
export const validFeeBp = (v: unknown, max = 1000): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;

/** Which fee applies to an order paid through this channel (pay_order.channel) */
export function feeBpOf(channel: string, bp: { alipay: number; wechat: number; apple: number }): number {
  if (channel.startsWith('alipay')) return bp.alipay;
  if (channel.startsWith('wx') || channel.startsWith('wechat')) return bp.wechat;
  if (channel.startsWith('apple')) return bp.apple;
  return 0;
}

/** How many days the reward for an order paid through this channel stays frozen */
export function freezeDaysOf(channel: string, days: { alipay: number; apple: number }): number {
  return channel.startsWith('apple') ? days.apple : days.alipay;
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
