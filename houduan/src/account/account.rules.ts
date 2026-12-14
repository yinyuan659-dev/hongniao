/**
 * Closing one's own account ("注销账号", 2026-12-14) — the rules, no database.
 *
 * Why it exists: an App that lets people create an account has to let them start deleting it inside the App (App Store review
 * guideline 5.1.1(v)); until now the privacy policy said "contact customer service".
 *
 * What the owner decided: the user asks for it in the App, the account stops working at once, the platform deletes the data by hand
 * afterwards. No new table, no new column: user.status gets a third value.
 *   0 normal | 1 banned by the platform (also: merged into another account, with merged_into set) | 2 closed by the user
 * Everything that only lets "status = 0" through (being shown, liked, messaged, recommended, logging in) already treats 2 like 1.
 *
 * What happens at the moment of closing (account.service.ts):
 *   - user.status = 2, hidden, and the real-person verification is taken off (id_hash, real_status, real_at) so the same ID card
 *     can verify a new account later;
 *   - every device of the account is removed and every login token stops working; the devices can register again as new accounts;
 *   - the events the person hosts that have not started are taken down; push tokens are dropped; live connections are cut.
 * What does NOT happen here: nothing is deleted. Profile, photos, moments, chat history stay in the database until the platform
 * deletes them by hand (the back office lists closed accounts). Beans are neither refunded nor moved.
 * There is no way back: with the devices removed and the ID released nobody can log into the account again.
 *
 * Who cannot close by themselves: a leader (trips, trip money and payee codes hang on the account — the platform has to take the
 * leader role off first) and somebody whose reward withdrawal is still going on (money is on its way).
 */
export const ACCOUNT_NORMAL = 0;
export const ACCOUNT_CLOSED = 2;
/** What the user has to type on the confirmation page */
export const CLOSE_WORD = '注销';

export interface CloseFacts {
  status: number;
  mergedInto: bigint | null;
  isLeader: boolean;
  /** Reward withdrawals that are pending / sent / disputed */
  openWithdraws: number;
}

/** null = may close; otherwise why not: { reason for programs, message for people } */
export function closeBlocked(f: CloseFacts): { reason: string; message: string } | null {
  if (f.status !== ACCOUNT_NORMAL || f.mergedInto !== null) return { reason: 'bad_account', message: '账号异常' };
  if (f.isLeader) return { reason: 'is_leader', message: '领队账号不能直接注销：名下有线路和收款码。请先联系平台取消领队身份。' };
  if (f.openWithdraws > 0) return { reason: 'withdraw_open', message: '你有一笔推荐奖励的提现还没结束，结束以后才能注销。' };
  return null;
}
