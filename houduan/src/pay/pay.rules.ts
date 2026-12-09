import { randomInt } from 'node:crypto';

/**
 * 支付的纯规则（不碰数据库、不发请求），本机能直接测：scripts/pay-try.ts。
 *
 * 金额一律用「分」的整数存和比较，不用小数：支付宝给的是 "1.00" 这样的字符串，进来先转成分。
 * 牵豆的单位是微元（1 牵豆 = 1 元 = 1,000,000 微元），1 分 = 10,000 微元。
 */

/** 充值档位（元 = 牵豆）。和 ai-wallet.service.ts 下发给页面的是同一份 */
export const TOPUP_AMOUNTS = [1, 5, 10, 30, 50, 100];
/** 订单多久不付自动关（分钟） */
export const ORDER_EXPIRE_MIN = 15;
/** 1 分钱 = 多少微元 */
export const MICRO_PER_FEN = 10_000;

export type PayChannel = 'alipay_pc' | 'alipay_wap';
export const PAY_CHANNELS: PayChannel[] = ['alipay_pc', 'alipay_wap'];

/** 订单状态。claimed / dispute 是第 2 步「领队收款码、手动确认」用的，现在不会出现 */
export type OrderStatus = 'pending' | 'paid' | 'closed' | 'claimed' | 'dispute' | 'part_refund' | 'refunded';

/** 分 → "1.00"（给支付宝、给人看） */
export function fenToYuan(fen: number): string {
  if (!Number.isInteger(fen) || fen < 0) throw new Error('金额不对');
  return `${Math.floor(fen / 100)}.${String(fen % 100).padStart(2, '0')}`;
}

/** "1" / "1.5" / "1.00" → 分；不是这种样子的（负数、三位小数、带空格、科学计数…）返回 null */
export function yuanToFen(v: unknown): number | null {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v : '';
  const m = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

/** 支付宝要的时间都是北京时间的 "yyyy-MM-dd HH:mm:ss"。服务器（容器）是 UTC，不能用本地时间 */
export function bjTime(d: Date): string {
  const b = new Date(d.getTime() + 8 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${b.getUTCFullYear()}-${p(b.getUTCMonth() + 1)}-${p(b.getUTCDate())} ${p(b.getUTCHours())}:${p(b.getUTCMinutes())}:${p(b.getUTCSeconds())}`;
}

/** 支付宝给的北京时间 "yyyy-MM-dd HH:mm:ss" → Date；不是这个样子返回 null */
export function parseBjTime(s: unknown): Date | null {
  const m = typeof s === 'string' ? /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(s) : null;
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - 8 * 3600_000;
  return Number.isFinite(t) ? new Date(t) : null;
}

const NO_ALPHABET = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ';
/**
 * 单号：前缀（P 订单 / R 退款单）+ 北京时间 yyMMddHHmmss + 12 位随机（数字和大写字母，去掉了 I、O）。一共 25 位。
 * 随机那一段够长：不登录也能凭订单号查「付没付」（付完跳回来的那一页），不能让人猜得出别人的单号。
 */
export function newNo(prefix: 'P' | 'R', now: Date = new Date()): string {
  const t = bjTime(now).replace(/\D/g, '').slice(2);
  let r = '';
  for (let i = 0; i < 12; i++) r += NO_ALPHABET[randomInt(NO_ALPHABET.length)];
  return prefix + t + r;
}
export const isNo = (s: unknown, prefix: 'P' | 'R'): s is string => typeof s === 'string' && new RegExp(`^${prefix}\\d{12}[0-9A-Z]{12}$`).test(s);

/** 充值入账、退款扣回、退款没成功退回，在牵豆流水（ai_ledger）里的幂等键 */
export const creditKey = (orderNo: string) => `pay:${orderNo}`;
export const refundBackKey = (refundNo: string) => `refund-back:${refundNo}`;

/** 是不是 iPhone App 里的内嵌网页发来的请求（App 里只能苹果内购，服务器这边也拦一道） */
export function isIosApp(ua: unknown): boolean {
  return typeof ua === 'string' && /PeiwanApp\/iOS/i.test(ua);
}

/** 按浏览器的 User-Agent 猜是手机还是电脑（页面没说用哪个通道时用） */
export function guessChannel(ua: unknown): PayChannel {
  return typeof ua === 'string' && /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(ua) ? 'alipay_wap' : 'alipay_pc';
}

// ---------- 支付宝通知的核对 ----------

/** 核对通知时用到的订单上的几样 */
export interface OrderForCheck {
  orderNo: string;
  amount: number;
  channel: string;
  payee: string;
  confirmMode: string;
}

export type NotifyVerdict =
  /** 付款成功，可以入账 */
  | { act: 'pay'; tradeNo: string; buyerId: string; paidAt: Date | null }
  /** 这种状态不用处理（等付款、交易关闭、退款后的通知…），回 success 就行 */
  | { act: 'ignore'; why: string }
  /** 核对不上：不入账，留底，回 fail */
  | { act: 'reject'; why: string };

/**
 * 验签通过以后的核对：订单号、金额、AppID、收款方都要和我们自己的记录一致，状态是付款成功才入账。
 * 支付宝文档要求商户自己做这几项校验（防止别的应用、别的金额的通知被拿来冒充）。
 * params 是通知里的全部参数（都是字符串）；sellerId 是我们的商户编号（2088 开头 16 位）。
 */
export function checkNotify(order: OrderForCheck | null, params: Record<string, string>, cfg: { appId: string; sellerId: string }): NotifyVerdict {
  if (!order) return { act: 'reject', why: '没有这笔订单' };
  if (params.out_trade_no !== order.orderNo) return { act: 'reject', why: '订单号对不上' };
  if (params.app_id !== cfg.appId) return { act: 'reject', why: `AppID 对不上（${String(params.app_id).slice(0, 20)}）` };
  // 没配收款方就一律不认：宁可靠查单兜底，也不在少核对一项的情况下入账
  if (!cfg.sellerId) return { act: 'reject', why: '服务器没配收款方编号' };
  if (params.seller_id !== cfg.sellerId) return { act: 'reject', why: `收款方对不上（${String(params.seller_id).slice(0, 20)}）` };
  if (!order.channel.startsWith('alipay') || order.payee !== 'platform' || order.confirmMode !== 'auto') {
    return { act: 'reject', why: '这笔订单不是走平台支付宝自动确认的' };
  }
  const fen = yuanToFen(params.total_amount);
  if (fen === null || fen !== order.amount) return { act: 'reject', why: `金额对不上（通知 ${String(params.total_amount).slice(0, 12)}，订单 ${fenToYuan(order.amount)}）` };

  const st = params.trade_status;
  if (st === 'TRADE_SUCCESS' || st === 'TRADE_FINISHED') {
    if (!params.trade_no) return { act: 'reject', why: '通知里没有支付宝交易号' };
    return { act: 'pay', tradeNo: params.trade_no.slice(0, 64), buyerId: String(params.buyer_id || params.buyer_open_id || '').slice(0, 64), paidAt: parseBjTime(params.gmt_payment) };
  }
  if (st === 'WAIT_BUYER_PAY' || st === 'TRADE_CLOSED') return { act: 'ignore', why: st };
  return { act: 'reject', why: `不认识的交易状态（${String(st).slice(0, 30)}）` };
}

// ---------- 退款 ----------

/** 这笔订单现在最多还能退多少（分）。只有付了款、走平台收的才能退 */
export function refundable(order: { status: string; amount: number; refunded: number; payee: string }): number {
  if (order.payee !== 'platform') return 0;
  if (order.status !== 'paid' && order.status !== 'part_refund') return 0;
  return Math.max(0, order.amount - order.refunded);
}

/** 退了 refunded 分以后订单是什么状态 */
export function statusAfterRefund(amount: number, refunded: number): OrderStatus {
  return refunded >= amount ? 'refunded' : refunded > 0 ? 'part_refund' : 'paid';
}
