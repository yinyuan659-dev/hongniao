import { BadRequestException } from '@nestjs/common';

/**
 * 支付第 2 步「领队用自己的收款码收旅行款」的纯规矩（不碰数据库），本机能直接测：scripts/trippay-try.ts。
 * 样稿 design/17-trip-pay.html；用户 2026-12-09 定的写在 AI进度文档.md §8.38。
 *
 * 钱是用户扫领队的收款码直接付给领队的，平台不经手，所以付没付只能靠人点：
 *   用户点「我付了」→ 领队点「收到了」。一直不确认就一直等（不自动算付成、不自动取消），提醒领队，用户可以申请平台介入。
 */

/** 一条线路怎么收钱：none 不在这里收 | deposit 只收定金 | split 定金 + 尾款 | full 一次付全款 */
export type TripPayMode = 'none' | 'deposit' | 'split' | 'full';
export const TRIP_PAY_MODES: TripPayMode[] = ['none', 'deposit', 'split', 'full'];
/** 一笔最多收多少元 */
export const TRIP_PAY_MAX = 99_999;

export type TripBiz = 'trip_deposit' | 'trip_balance' | 'trip_full';
export const TRIP_BIZ_LABEL: Record<TripBiz, string> = { trip_deposit: '定金', trip_balance: '尾款', trip_full: '全款' };
export const isTripBiz = (v: unknown): v is TripBiz => v === 'trip_deposit' || v === 'trip_balance' || v === 'trip_full';

/** 收款码是哪种：wx 微信 | ali 支付宝。订单的 channel 里记成 qr_wx / qr_ali */
export type QrKind = 'wx' | 'ali';
export const isQrKind = (v: unknown): v is QrKind => v === 'wx' || v === 'ali';

/**
 * 手动确认的单的状态：
 *   claimed 用户说付了、等领队确认 | paid 领队确认收到（或平台认定已付）| denied 领队说没收到
 *   dispute 用户申请了平台介入、平台处理中 | closed 关了（用户自己取消 / 平台认定没付）
 * **没有「已退」**：原来领队能标一句「我已经退给他了」（状态 refunded、已定人数减 1），2026-12-09 23:59 用户定拿掉——付了就不退。
 * 领队线下真要退钱是他和用户之间的事，这里不记。（页面上「平台不经手、也退不了」那几句提醒还在：那是告诉付钱的人别指望平台退。）
 */
export type TripPayStatus = 'claimed' | 'paid' | 'denied' | 'dispute' | 'closed';
/** 还没了结的（同一个人对同一条线路的同一笔，同时只能有一张这样的单） */
export const TRIP_PAY_OPEN: TripPayStatus[] = ['claimed', 'denied', 'dispute'];

/** 用户点「我付了」以后多久可以申请平台介入（领队说没收到的不用等） */
export const APPEAL_AFTER_MS = 24 * 3600_000;
/** 隔多久提醒领队一次、最多提醒几次（不算用户点「我付了」时的那一次） */
export const REMIND_EVERY_MS = 24 * 3600_000;
export const REMIND_MAX = 3;
/** 一笔单最多带几张付款截图 */
export const PROOF_MAX = 4;

const int = (v: unknown) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Math.floor(Number(v)) : NaN);

/** 检查领队填的「怎么收钱」；不对就报错，对了返回整理好的三样（用不到的金额记成 0） */
export function cleanTripPay(dto: any): { payMode: TripPayMode; deposit: number; balance: number } {
  const payMode: TripPayMode = TRIP_PAY_MODES.includes(dto?.payMode) ? dto.payMode : 'none';
  if (payMode === 'none') return { payMode, deposit: 0, balance: 0 };
  const money = (v: unknown, what: string) => {
    const n = int(v);
    if (!(n >= 1 && n <= TRIP_PAY_MAX)) throw new BadRequestException(`${what}填 1～${TRIP_PAY_MAX} 元的整数`);
    return n;
  };
  if (payMode === 'deposit') return { payMode, deposit: money(dto?.deposit, '定金'), balance: 0 };
  if (payMode === 'split') return { payMode, deposit: money(dto?.deposit, '定金'), balance: money(dto?.balance, '尾款') };
  return { payMode, deposit: 0, balance: money(dto?.balance, '全款') };
}

/** 这条线路要付哪几笔、各多少元（按先后顺序） */
export function tripPayPlan(t: { payMode: string; deposit: number; balance: number }): { biz: TripBiz; yuan: number }[] {
  if (t.payMode === 'deposit') return [{ biz: 'trip_deposit', yuan: t.deposit }];
  if (t.payMode === 'split') return [{ biz: 'trip_deposit', yuan: t.deposit }, { biz: 'trip_balance', yuan: t.balance }];
  if (t.payMode === 'full') return [{ biz: 'trip_full', yuan: t.balance }];
  return [];
}

/** 一句话说这条线路怎么收：「定金 ¥500 + 尾款 ¥3,480」 */
export function tripPayText(t: { payMode: string; deposit: number; balance: number }): string {
  return tripPayPlan(t).map((p) => `${TRIP_BIZ_LABEL[p.biz]} ¥${p.yuan.toLocaleString('en-US')}`).join(' + ');
}

/**
 * 群聊页顶上线路卡的那行小字（给付钱的人看）：现在轮到哪一笔、它到哪一步了。都付清了、或者这条线路不在这里收 → null。
 * stateOf(biz) = 这个人这一笔最新的、没关掉的那张单的状态；没有单是 null。
 */
export function payTipOf(plan: { biz: TripBiz; yuan: number }[], stateOf: (biz: TripBiz) => string | null): { biz: TripBiz; text: string } | null {
  for (const p of plan) {
    const s = stateOf(p.biz);
    const label = TRIP_BIZ_LABEL[p.biz];
    if (s === 'paid') continue;
    if (s === 'claimed') return { biz: p.biz, text: `${label}等领队确认` };
    if (s === 'denied') return { biz: p.biz, text: `领队说没收到${label}` };
    if (s === 'dispute') return { biz: p.biz, text: `${label}平台处理中` };
    return { biz: p.biz, text: `${label}还没付` }; // 没有单
  }
  return null;
}

/** 这一笔是不是「第一笔」：确认收到第一笔时「已经定下来的人数」自动加 1；尾款不动人数 */
export const isFirstPay = (biz: string) => biz === 'trip_deposit' || biz === 'trip_full';

/** 订单上记的一件事 */
export interface PayLog {
  at: string;
  by: 'user' | 'leader' | 'admin' | 'system';
  act: 'claim' | 'proof' | 'confirm' | 'deny' | 'cancel' | 'appeal' | 'judge_paid' | 'judge_closed' | 'judge_back' | 'remind';
  note?: string;
}
export function readLog(raw: unknown): PayLog[] {
  return Array.isArray(raw) ? (raw.filter((x) => x && typeof x === 'object' && typeof (x as PayLog).at === 'string' && typeof (x as PayLog).act === 'string') as PayLog[]) : [];
}
export function readProof(raw: unknown): string[] {
  try {
    const a = JSON.parse(typeof raw === 'string' && raw ? raw : '[]');
    return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export type TripPayAct = 'claim' | 'confirm' | 'deny' | 'cancel' | 'appeal' | 'judge_paid' | 'judge_closed' | 'judge_back';

/**
 * 谁在什么状态下能做什么、做完变成什么状态。不能做返回一句说明（给人看的），能做返回新状态。
 * status 传 null = 还没有单（或者上一张已经关了）。
 */
export function tripPayNext(status: TripPayStatus | null, act: TripPayAct, ctx: { lastClaimAt?: Date | null; now?: Date } = {}): { to: TripPayStatus } | { no: string } {
  const now = ctx.now ?? new Date();
  switch (act) {
    case 'claim': // 用户：我付了
      if (status === null || status === 'denied') return { to: 'claimed' };
      if (status === 'claimed') return { no: '已经提交过了，等领队确认' };
      if (status === 'dispute') return { no: '平台正在处理这一笔，等结论' };
      return { no: '这一笔已经付过了' };
    case 'confirm': // 领队：收到了（说过没收到以后发现到账了，也能改成收到）
      return status === 'claimed' || status === 'denied' ? { to: 'paid' } : { no: status === 'dispute' ? '这一笔在平台那里处理，等平台的结论' : '这一笔现在不用确认' };
    case 'deny': // 领队：还没收到
      return status === 'claimed' ? { to: 'denied' } : { no: '这一笔现在不用确认' };
    case 'cancel': // 用户：其实没付 / 点错了
      return status === 'claimed' || status === 'denied' ? { to: 'closed' } : { no: status === 'dispute' ? '平台正在处理这一笔，等结论' : '这一笔现在不能取消' };
    case 'appeal': // 用户：申请平台介入
      if (status === 'denied') return { to: 'dispute' };
      if (status === 'claimed') {
        const waited = ctx.lastClaimAt ? now.getTime() - ctx.lastClaimAt.getTime() : 0;
        return waited >= APPEAL_AFTER_MS ? { to: 'dispute' } : { no: '领队可能还没看到。等满 24 小时他还没确认，再申请平台介入' };
      }
      return { no: status === 'dispute' ? '已经申请过了，等平台的结论' : '这一笔现在不用申请介入' };
    case 'judge_paid': // 平台：认定已付
      return status === 'dispute' ? { to: 'paid' } : { no: '这一笔现在不在平台处理中' };
    case 'judge_closed': // 平台：认定没付，关闭这一笔
      return status === 'dispute' ? { to: 'closed' } : { no: '这一笔现在不在平台处理中' };
    case 'judge_back': // 平台：退回给双方自己协商
      return status === 'dispute' ? { to: 'denied' } : { no: '这一笔现在不在平台处理中' };
  }
}

/** 最近一次「我付了」是什么时候（申请介入要从它算起等 24 小时） */
export function lastClaimAt(log: PayLog[]): Date | null {
  const hit = [...log].reverse().find((l) => l.act === 'claim');
  return hit ? new Date(hit.at) : null;
}
